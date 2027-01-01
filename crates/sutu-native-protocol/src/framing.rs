//! Bounded NDJSON for a private panel pipe. No pixels, file paths or keys.
use serde::{de::DeserializeOwned, Serialize};
use std::io::{self, BufRead, Write};

use crate::MAX_PANEL_FRAME;

pub fn read_frame<T: DeserializeOwned>(input: &mut impl BufRead) -> io::Result<Option<T>> {
    let mut frame = Vec::new();
    loop {
        let data = input.fill_buf()?;
        if data.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "partial panel frame",
                ))
            };
        }
        let newline = data.iter().position(|&b| b == b'\n');
        let take = newline.map_or(data.len(), |n| n + 1);
        let body = if newline.is_some() { take - 1 } else { take };
        if frame.len() + body > MAX_PANEL_FRAME {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "oversized panel frame",
            ));
        }
        frame.extend_from_slice(&data[..body]);
        input.consume(take);
        if newline.is_some() {
            return serde_json::from_slice(&frame)
                .map(Some)
                .map_err(io::Error::other);
        }
    }
}

pub fn write_frame<T: Serialize>(out: &mut impl Write, message: &T) -> io::Result<()> {
    let bytes = serde_json::to_vec(message).map_err(io::Error::other)?;
    if bytes.len() > MAX_PANEL_FRAME {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized panel frame",
        ));
    }
    out.write_all(&bytes)?;
    out.write_all(b"\n")?;
    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    #[test]
    fn reject_oversized_and_partial_frames() {
        let mut oversized = Cursor::new(vec![b' '; MAX_PANEL_FRAME + 1]);
        assert_eq!(
            read_frame::<u64>(&mut oversized).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        assert_eq!(
            read_frame::<u64>(&mut Cursor::new(b"12"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
        let mut buf = Vec::new();
        write_frame(&mut buf, &42u64).unwrap();
        assert_eq!(read_frame::<u64>(&mut Cursor::new(buf)).unwrap(), Some(42));
    }
}
