use bytes::Bytes;
use iroh::endpoint::{ReadExactError, RecvStream, SendStream};
use starlink_protocol::{DATA_HEADER_LEN, DIGEST_LEN, DataHeader, Digest};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
use tokio_rustls::TlsStream;

use crate::TransportError;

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
                stream.write_all(&header.encode()).await?;
                stream.write_all(&payload).await?;
                stream.write_all(digest).await?;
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

    /// Reads the payload into `out`, then the digest trailer.
    pub async fn recv_payload(&mut self, out: &mut [u8]) -> Result<Digest, TransportError> {
        let mut digest = [0u8; DIGEST_LEN];
        match self {
            Self::Tcp(stream) => {
                stream.read_exact(out).await?;
                stream.read_exact(&mut digest).await?;
            }
            Self::Quic(stream) => {
                stream.read_exact(out).await.map_err(TransportError::quic)?;
                stream
                    .read_exact(&mut digest)
                    .await
                    .map_err(TransportError::quic)?;
            }
        }
        Ok(digest)
    }
}
