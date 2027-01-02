import java.util.Base64

plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// The key that signs releases, from the environment. All four values belong
// together; a missing one is a mistake, not a reason to sign with another key.
val releaseKey = listOf(
    "ANDROID_KEYSTORE_BASE64",
    "ANDROID_KEYSTORE_PASSWORD",
    "ANDROID_KEY_ALIAS",
    "ANDROID_KEY_PASSWORD",
).associateWith { name -> providers.environmentVariable(name).orNull?.takeIf { it.isNotBlank() } }
val hasReleaseKey = releaseKey.values.any { it != null }
if (hasReleaseKey) {
    val missing = releaseKey.filterValues { it == null }.keys
    require(missing.isEmpty()) { "Missing for signing: ${missing.joinToString()}" }
}

android {
    namespace = "app.starlink.starlink_app"
    compileSdk = 37
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
        isCoreLibraryDesugaringEnabled = true
    }

    defaultConfig {
        applicationId = "app.starlink.starlink_app"
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        create("release") {
            if (hasReleaseKey) {
                val keystore = layout.buildDirectory.file("signing/release.keystore").get().asFile
                keystore.parentFile.mkdirs()
                keystore.writeBytes(
                    Base64.getMimeDecoder()
                        .decode(releaseKey.getValue("ANDROID_KEYSTORE_BASE64")),
                )
                storeFile = keystore
                storePassword = releaseKey.getValue("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = releaseKey.getValue("ANDROID_KEY_ALIAS")
                keyPassword = releaseKey.getValue("ANDROID_KEY_PASSWORD")
            } else {
                // The same key on every computer, so that every build can
                // update every other one. It is public: never use it in a
                // store. See docs/ANDROID_RELEASE.md.
                storeFile = file("dev-release.keystore")
                storePassword = "starlink-dev"
                keyAlias = "starlink-dev"
                keyPassword = "starlink-dev"
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
}
