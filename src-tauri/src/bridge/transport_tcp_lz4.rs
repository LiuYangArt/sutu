pub fn compress_payload(payload: &[u8]) -> Vec<u8> {
    lz4_flex::compress_prepend_size(payload)
}

pub fn decompress_payload(compressed: &[u8]) -> Result<Vec<u8>, String> {
    lz4_flex::decompress_size_prepended(compressed).map_err(|error| error.to_string())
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
}
