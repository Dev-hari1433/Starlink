//! Hands the Java context to the libraries that ask Android for its network
//! settings. The app calls this before it starts the engine.
#![allow(unsafe_code)]

use std::{
    ffi::c_void,
    fs::File,
    os::fd::{FromRawFd, OwnedFd},
    path::Path,
    sync::OnceLock,
};

use jni::{
    EnvUnowned, JValue, JavaVM, jni_sig, jni_str,
    objects::{JClass, JObject, JString},
    refs::Global,
    strings::JNIStr,
};
use starlink_core::{Document, DocumentAccess};

/// `NativeBridge`, which other threads cannot find by its name.
static BRIDGE: OnceLock<(JavaVM, Global<JClass<'static>>)> = OnceLock::new();

/// Calls a function of `NativeBridge` that takes a text and returns the number
/// of a file it opened, or a negative one.
fn open_with(method: &'static JNIStr, text: &str) -> Option<File> {
    let (vm, bridge) = BRIDGE.get()?;
    let number = vm
        .attach_current_thread(|env| -> jni::errors::Result<i32> {
            let text = env.new_string(text)?;
            env.call_static_method(
                bridge,
                method,
                jni_sig!("(Ljava/lang/String;)I"),
                &[JValue::Object(&text)],
            )?
            .i()
        })
        .inspect_err(|error| tracing::debug!(%error, "Android did not open the file"))
        .ok()?;
    // SAFETY: the Kotlin side detached the descriptor, so it is ours alone.
    (number >= 0).then(|| File::from(unsafe { OwnedFd::from_raw_fd(number) }))
}

/// See [`starlink_core::set_direct_opener`].
fn open_directly(path: &Path) -> Option<File> {
    open_with(jni_str!("openPart"), path.to_str()?)
}

fn open_document(address: &str) -> Option<File> {
    open_with(jni_str!("openDocument"), address)
}

/// Kotlin answers with one line per entry, its parts separated by tabs.
fn list_documents(address: &str) -> Option<Vec<Document>> {
    let (vm, bridge) = BRIDGE.get()?;
    let text = vm
        .attach_current_thread(|env| -> jni::errors::Result<String> {
            let address = env.new_string(address)?;
            let answer = env
                .call_static_method(
                    bridge,
                    jni_str!("listDocuments"),
                    jni_sig!("(Ljava/lang/String;)Ljava/lang/String;"),
                    &[JValue::Object(&address)],
                )?
                .l()?;
            let answer = env.cast_local::<JString>(answer)?;
            answer.try_to_string(env)
        })
        .inspect_err(|error| tracing::warn!(%error, "Android did not list the document"))
        .ok()?;
    let entries: Option<Vec<Document>> = text.lines().map(parse_document).collect();
    entries.filter(|entries| !entries.is_empty())
}

fn parse_document(line: &str) -> Option<Document> {
    let mut parts = line.splitn(5, '\t');
    let mut next = || parts.next();
    let (kind, size, modified, address, path) = (next()?, next()?, next()?, next()?, next()?);
    Some(Document {
        address: address.to_owned(),
        path: path.to_owned(),
        size: size.parse().ok()?,
        modified_ms: modified.parse().ok()?,
        is_empty_dir: kind == "d",
    })
}

/// `NativeBridge.install(context)` in Kotlin.
#[unsafe(no_mangle)]
pub extern "system" fn Java_app_starlink_starlink_1app_NativeBridge_install<'local>(
    mut env: EnvUnowned<'local>,
    class: JClass<'local>,
    context: JObject<'local>,
) {
    env.with_env(|env| -> jni::errors::Result<()> {
        let bridge = env.new_global_ref(class)?;
        if BRIDGE.set((env.get_java_vm()?, bridge)).is_ok() {
            starlink_core::set_direct_opener(open_directly);
            starlink_core::set_document_access(DocumentAccess {
                list: list_documents,
                open: open_document,
            });
        }
        let vm = env.get_java_vm()?.get_raw().cast::<c_void>();
        let context = env.new_global_ref(context)?.into_raw().cast::<c_void>();
        // SAFETY: the virtual machine and the leaked global reference stay valid
        // until the process ends, and the app calls this once per process.
        unsafe { ndk_context::initialize_android_context(vm, context) };
        Ok(())
    })
    .resolve::<jni::errors::LogErrorAndDefault>();
}
