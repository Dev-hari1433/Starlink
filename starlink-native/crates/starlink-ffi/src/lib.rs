//! Thin Flutter bindings: flat copies of the engine's types, and no logic that
//! the engine does not already have.

#[cfg(target_os = "android")]
mod android;
pub mod api;
#[allow(unsafe_code, clippy::all, clippy::unwrap_used, clippy::expect_used)]
mod frb_generated;

// Avoids the system allocator's global locks under multi-gigabit TLS.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;
