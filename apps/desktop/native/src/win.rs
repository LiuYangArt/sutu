use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi::{bindgen_prelude::Buffer, Env, Error, JsFunction, JsUnknown, Result, TypedArrayType};
use napi_derive::napi;
use std::{cell::RefCell, sync::Arc};
use sutu_input::{
    backend::{TabletBackend, TabletConfig},
    packet_stream::PacketStream,
    wintab_backend::WinTabBackend,
};

struct Session {
    backend: WinTabBackend,
    stream: Arc<PacketStream>,
}
thread_local! {static SESSION:RefCell<Option<Session>>=const{RefCell::new(None)};}

#[napi]
pub fn start(handle: Buffer, wake: JsFunction) -> Result<String> {
    let bytes = handle
        .as_ref()
        .try_into()
        .map_err(|_| Error::from_reason("Invalid HWND width"))?;
    let hwnd = isize::from_ne_bytes(bytes);
    SESSION.with_borrow_mut(|state| {
        if state.is_some() {
            return Err(Error::from_reason("WinTab session already active"));
        }
        let notify: ThreadsafeFunction<(), ErrorStrategy::Fatal> =
            wake.create_threadsafe_function(1, |_| Ok(Vec::<u32>::new()))?;
        let stream = Arc::new(PacketStream::new(move || {
            notify.call((), ThreadsafeFunctionCallMode::NonBlocking);
        }));
        let mut backend = WinTabBackend::new();
        backend
            .bind_stream(hwnd, stream.clone())
            .map_err(Error::from_reason)?;
        backend
            .init(&TabletConfig::default())
            .map_err(Error::from_reason)?;
        backend.start().map_err(Error::from_reason)?;
        *state = Some(Session { backend, stream });
        Ok("wintab".to_owned())
    })
}
#[napi]
pub fn read(env: Env) -> Result<JsUnknown> {
    SESSION.with_borrow(|state| {
        let session = state
            .as_ref()
            .ok_or_else(|| Error::from_reason("Inactive WinTab"))?;
        let Some(points) = session.stream.read().map_err(Error::from_reason)? else {
            return Ok(env.get_null()?.into_unknown());
        };
        // Allocate inside the V8 cage rather than attaching a Rust-owned buffer.
        let length = points.len() * 13;
        let mut buffer = env.create_arraybuffer(length * 8)?;
        for (dest, value) in buffer
            .as_mut()
            .chunks_exact_mut(8)
            .zip(points.iter().flat_map(crate::row))
        {
            dest.copy_from_slice(&value.to_ne_bytes());
        }
        Ok(buffer
            .into_raw()
            .into_typedarray(TypedArrayType::Float64, length, 0)?
            .into_unknown())
    })
}
#[napi]
pub fn reset() -> f64 {
    SESSION.with_borrow(|state| state.as_ref().map_or(0., |s| s.stream.reset() as f64))
}
#[napi]
pub fn stop() -> f64 {
    SESSION.with_borrow_mut(|state| {
        state.take().map_or(0., |mut session| {
            session.backend.stop();
            session.stream.reset() as f64
        })
    })
}

#[napi]
pub fn clock() -> Vec<f64> {
    sutu_input::clock::calibration_sample()
        .map(|x| x as f64)
        .to_vec()
}
