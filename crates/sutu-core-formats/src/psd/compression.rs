use byteorder::ReadBytesExt;
use std::io::{self, Cursor, Read};

#[derive(Debug, thiserror::Error)]
#[allow(dead_code)]
pub enum CompressionError {
    #[error("IO error: {0}")]
    Io(#[from] io::Error),

    #[error("Decompression output size mismatch: expected {expected}, got {actual}")]
    SizeMismatch { expected: usize, actual: usize },
}

pub fn packbits_encode(input: &[u8]) -> Vec<u8> {
    if input.is_empty() {
        return Vec::new();
    }

    let mut output = Vec::with_capacity(input.len());
    let mut index = 0usize;
    while index < input.len() {
        let mut run_len = 1usize;
        while index + run_len < input.len()
            && input[index + run_len] == input[index]
            && run_len < 128
        {
            run_len += 1;
        }

        if run_len >= 3 {
            output.push((1_i16 - run_len as i16) as u8);
            output.push(input[index]);
            index += run_len;
            continue;
        }

        let start = index;
        while index < input.len() && index - start < 128 {
            if index + 2 < input.len()
                && input[index] == input[index + 1]
                && input[index] == input[index + 2]
                && index > start
            {
                break;
            }
            index += 1;
        }

        let literal_len = index - start;
        if literal_len > 0 {
            output.push((literal_len - 1) as u8);
            output.extend_from_slice(&input[start..index]);
        }
    }

    output
}

#[allow(dead_code)]
pub fn packbits_decode(input: &[u8], expected_len: usize) -> Result<Vec<u8>, CompressionError> {
    let mut output = Vec::with_capacity(expected_len);
    let mut cursor = Cursor::new(input);

    while output.len() < expected_len && cursor.position() < input.len() as u64 {
        let marker = cursor.read_i8()?;
        if marker >= 0 {
            let count = marker as usize + 1;
            let mut literal = vec![0u8; count];
            cursor.read_exact(&mut literal)?;
            output.extend(literal);
        } else if marker > -128 {
            let count = (1 - marker as i16) as usize;
            let value = cursor.read_u8()?;
            output.extend(std::iter::repeat(value).take(count));
        }
    }

    if output.len() < expected_len {
        return Err(CompressionError::SizeMismatch {
            expected: expected_len,
            actual: output.len(),
        });
    }

    if output.len() > expected_len {
        output.truncate(expected_len);
    }

    Ok(output)
}

pub fn encode_scanline(row: &[u8]) -> (u16, Vec<u8>) {
    let compressed = packbits_encode(row);
    (compressed.len() as u16, compressed)
}

pub fn encode_channel(rows: &[&[u8]]) -> (Vec<u16>, Vec<u8>) {
    let mut row_counts = Vec::with_capacity(rows.len());
    let mut compressed = Vec::new();

    for row in rows {
        let (count, data) = encode_scanline(row);
        row_counts.push(count);
        compressed.extend(data);
    }

    (row_counts, compressed)
}
