//! Hands the Java context to the libraries that ask Android for its network
//! settings. The app calls this before it starts the engine.
#![allow(unsafe_code)]

use std::ffi::c_void;

use jni::{EnvUnowned, objects::JClass, objects::JObject};

/// `NativeBridge.install(context)` in Kotlin.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_starlink_starlink_1app_NativeBridge_install<'local>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    context: JObject<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let vm = env.get_java_vm()?.get_raw().cast::<c_void>();
        let context = env.new_global_ref(context)?.into_raw().cast::<c_void>();
        // SAFETY: the virtual machine and the leaked global reference stay valid
        // until the process ends, and the app calls this once per process.
        unsafe { ndk_context::initialize_android_context(vm, context) };
        Ok(())
    })
    .resolve::<jni::errors::LogErrorAndDefault>();
}
