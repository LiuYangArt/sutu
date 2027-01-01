#![cfg(any(feature = "ora", feature = "psd", feature = "recovery"))]
use sutu_native_engine::{CanvasSize, Engine, Limits};
#[test]
fn single_layer_codecs_refuse_layered_root() {
    let mut e = Engine::new(1, CanvasSize::new(32, 32).unwrap(), Limits::default());
    e.add_raster_layer("Top".into()).unwrap();
    let root = e.snapshot();
    #[cfg(feature = "ora")]
    assert!(matches!(
        sutu_native_storage::encode_ora(&root, 65536),
        Err(sutu_native_storage::StorageError::Engine(
            sutu_native_engine::EngineError::UnsupportedLayeredDocument
        ))
    ));
    #[cfg(feature = "psd")]
    {
        let path = std::env::temp_dir().join(format!(
            "sutu-layered-refuse-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert!(!path.exists());
        assert!(matches!(
            sutu_native_storage::write_new_psd_reference_copy(&path, &root, 65536),
            Err(sutu_native_storage::PsdCopyError::Engine(
                sutu_native_engine::EngineError::UnsupportedLayeredDocument
            ))
        ));
        assert!(!path.exists());
    }
    #[cfg(feature = "recovery")]
    assert!(matches!(
        sutu_native_storage::recovery::RecoveryImage::from_cpu(
            &root,
            sutu_native_storage::recovery::RecoveryBudget::default()
        ),
        Err(sutu_native_storage::recovery::RecoveryError::Unsupported)
    ));
}
