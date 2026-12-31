use bytes::{Buf, BytesMut};
use starlink_protocol::{
    ControlFrame, ProtocolError,
    control::{MAX_CONTROL_FRAME, MAX_PREAUTH_FRAME},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::TransportError;

/// Sending half of the control stream.
pub struct ControlTx {
    writer: Box<dyn AsyncWrite + Send + Unpin>,
}

/// Receiving half of the control stream.
pub struct ControlRx {
    reader: Box<dyn AsyncRead + Send + Unpin>,
    buffer: BytesMut,
    limit: usize,
}

impl ControlTx {
    pub fn new(writer: impl AsyncWrite + Send + Unpin + 'static) -> Self {
        Self {
            writer: Box::new(writer),
        }
    }

    pub async fn send(&mut self, frame: &ControlFrame) -> Result<(), TransportError> {
        self.writer.write_all(&frame.encode()?).await?;
        self.writer.flush().await?;
        Ok(())
    }

    /// Signals an orderly end of the stream.
    pub async fn finish(&mut self) -> Result<(), TransportError> {
        Ok(self.writer.shutdown().await?)
    }
}

impl ControlRx {
    pub fn new(reader: impl AsyncRead + Send + Unpin + 'static) -> Self {
        Self {
            reader: Box::new(reader),
            buffer: BytesMut::new(),
            limit: MAX_PREAUTH_FRAME,
        }
    }

    pub(crate) fn authenticated(&mut self) {
        self.limit = MAX_CONTROL_FRAME;
    }

    /// Next frame. Cancel-safe: partial frames stay buffered.
    pub async fn recv(&mut self) -> Result<ControlFrame, TransportError> {
        loop {
            if let Some(prefix) = self.buffer.first_chunk::<4>() {
                let size = u32::from_le_bytes(*prefix) as usize;
                if size > self.limit {
                    return Err(ProtocolError::FrameTooLarge {
                        size,
                        limit: self.limit,
                    }
                    .into());
                }
                if self.buffer.len() >= 4 + size {
                    self.buffer.advance(4);
                    let body = self.buffer.split_to(size);
                    return Ok(ControlFrame::decode(&body)?);
                }
            }
            self.buffer.reserve(8 * 1024);
            if self.reader.read_buf(&mut self.buffer).await? == 0 {
                return Err(TransportError::Closed);
            }
        }
    }
}
