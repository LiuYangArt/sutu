use std::io::{Cursor, Read};

pub fn compress_payload(payload: &[u8]) -> Vec<u8> {
    lz4_flex::compress_prepend_size(payload)
}

fn try_decompress_lz4_frame(compressed: &[u8]) -> Result<Vec<u8>, String> {
    let mut decoder = lz4_flex::frame::FrameDecoder::new(Cursor::new(compressed));
    let mut decompressed = Vec::new();
    decoder
        .read_to_end(&mut decompressed)
        .map_err(|error| error.to_string())?;
    Ok(decompressed)
}

pub fn decompress_payload(compressed: &[u8]) -> Result<Vec<u8>, String> {
    match lz4_flex::decompress_size_prepended(compressed) {
        Ok(decoded) => Ok(decoded),
        Err(primary_error) => try_decompress_lz4_frame(compressed).map_err(|frame_error| {
            format!(
                "failed to decode lz4 payload (prepend-size: {primary_error}; frame: {frame_error})"
            )
        }),
    }
}

pub fn decode_chunk_payload(chunk_payload: &[u8], expected_len: usize) -> Result<Vec<u8>, String> {
    if chunk_payload.len() == expected_len {
        return Ok(chunk_payload.to_vec());
    }

    let decompressed = decompress_payload(chunk_payload)?;
    if decompressed.len() < expected_len {
        return Err(format!(
            "decoded payload is smaller than expected: {} < {}",
            decompressed.len(),
            expected_len
        ));
    }
    Ok(decompressed[..expected_len].to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bridge_tcp_lz4_roundtrip() {
        let payload = vec![7u8; 4096];
        let compressed = compress_payload(&payload);
        let decompressed = decompress_payload(&compressed).expect("lz4 decompress should succeed");
        assert_eq!(decompressed, payload);
    }

    #[test]
    fn bridge_tcp_lz4_decode_chunk_supports_raw_fallback() {
        let payload = vec![9u8; 128];
        let decoded = decode_chunk_payload(&payload, payload.len()).expect("raw fallback");
        assert_eq!(decoded, payload);
    }
}
