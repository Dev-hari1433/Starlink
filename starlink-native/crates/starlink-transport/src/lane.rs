use std::{
    io::IoSlice,
    sync::atomic::{AtomicU64, Ordering},
};

use bytes::Bytes;
use iroh::endpoint::{ReadExactError, RecvStream, SendStream};
use starlink_protocol::{DATA_HEADER_LEN, DIGEST_LEN, DataHeader, Digest, ProtocolError};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use tokio_rustls::TlsStream;

use crate::{TcpHealth, TransportError, tcp_info};

/// How often a block that is being read counts as progress.
const PROGRESS_STEP: usize = 64 * 1024;

/// Sending end of one data lane.
#[derive(Debug)]
pub enum LaneTx {
    Tcp(Box<TlsStream<TcpStream>>),
    Quic(SendStream),
}

/// Receiving end of one data lane.
#[derive(Debug)]
pub enum LaneRx {
    Tcp(Box<TlsStream<TcpStream>>),
    Quic(RecvStream),
}

impl LaneTx {
    /// Writes `[header][payload][digest]`. Returns once the transport has taken
    /// every byte. QUIC keeps `payload` alive, without copying it, until the
    /// peer has acknowledged it, so the slab budget also bounds unacked data.
    pub async fn send_block(
        &mut self,
        header: &DataHeader,
        payload: Bytes,
        digest: &Digest,
    ) -> Result<(), TransportError> {
        match self {
            Self::Tcp(stream) => {
                // One gathered write, so that every TLS record but the last is
                // full instead of header and digest travelling on their own.
                let header = header.encode();
                let mut parts = [
                    IoSlice::new(&header),
                    IoSlice::new(&payload),
                    IoSlice::new(digest),
                ];
                let mut left = &mut parts[..];
                while !left.is_empty() {
                    let written = stream.write_vectored(left).await?;
                    if written == 0 {
                        return Err(TransportError::Closed);
                    }
                    IoSlice::advance_slices(&mut left, written);
                }
                stream.flush().await?;
            }
            Self::Quic(stream) => {
                let mut chunks = [
                    Bytes::copy_from_slice(&header.encode()),
                    payload,
                    Bytes::copy_from_slice(digest),
                ];
                stream
                    .write_all_chunks(&mut chunks)
                    .await
                    .map_err(TransportError::quic)?;
            }
        }
        Ok(())
    }

    /// What the system knows about this lane. QUIC lanes share one connection,
    /// see [`crate::TransportSession::losses`].
    pub fn tcp_health(&self) -> Option<TcpHealth> {
        match self {
            Self::Tcp(stream) => tcp_info::read(stream.get_ref().0),
            Self::Quic(_) => None,
        }
    }

    /// Ends the lane after its last block.
    pub async fn finish(&mut self) -> Result<(), TransportError> {
        match self {
            Self::Tcp(stream) => Ok(stream.shutdown().await?),
            Self::Quic(stream) => stream.finish().map_err(TransportError::quic),
        }
    }
}

impl LaneRx {
    /// Next header, or `None` when the sender finished the lane.
    pub async fn recv_header(&mut self) -> Result<Option<DataHeader>, TransportError> {
        let mut raw = [0u8; DATA_HEADER_LEN];
        match self {
            Self::Tcp(stream) => {
                let first = stream.read(&mut raw).await?;
                if first == 0 {
                    return Ok(None);
                }
                stream.read_exact(&mut raw[first..]).await?;
            }
            Self::Quic(stream) => match stream.read_exact(&mut raw).await {
                Ok(()) => {}
                Err(ReadExactError::FinishedEarly(0)) => return Ok(None),
                Err(error) => return Err(TransportError::quic(error)),
            },
        }
        Ok(Some(DataHeader::decode(&raw)?))
    }

    /// Reads how long a compressed payload is, which must be at most `limit`.
    pub async fn recv_compressed_len(&mut self, limit: u32) -> Result<u32, TransportError> {
        let mut raw = [0; 4];
        self.read_exact(&mut raw).await?;
        let size = u32::from_le_bytes(raw);
        if size > limit {
            return Err(ProtocolError::FrameTooLarge {
                size: size as usize,
                limit: limit as usize,
            }
            .into());
        }
        Ok(size)
    }

    /// Reads the payload into `out`, then the digest trailer. Adds to `arrived`
    /// on the way, because one block can take a minute on a slow connection.
    pub async fn recv_payload(
        &mut self,
        out: &mut [u8],
        arrived: &AtomicU64,
    ) -> Result<Digest, TransportError> {
        let mut digest = [0u8; DIGEST_LEN];
        for part in out.chunks_mut(PROGRESS_STEP) {
            self.read_exact(part).await?;
            arrived.fetch_add(part.len() as u64, Ordering::Relaxed);
        }
        self.read_exact(&mut digest).await?;
        Ok(digest)
    }

    async fn read_exact(&mut self, out: &mut [u8]) -> Result<(), TransportError> {
        match self {
            Self::Tcp(stream) => {
                stream.read_exact(out).await?;
            }
            Self::Quic(stream) => {
                stream.read_exact(out).await.map_err(TransportError::quic)?;
            }
        }
        Ok(())
    }
}
