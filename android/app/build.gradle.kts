import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing: provide android/keystore.properties (storeFile, storePassword,
// keyAlias, keyPassword) or the KITSUNE_KEYSTORE_* environment variables.
// Without them the release APK is signed with the debug key so it can still be
// sideloaded onto a TV.
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun signingValue(prop: String, env: String): String? =
    keystoreProps.getProperty(prop) ?: System.getenv(env)

val releaseStoreFile = signingValue("storeFile", "KITSUNE_KEYSTORE_FILE")
val hasReleaseSigning = releaseStoreFile != null && file(releaseStoreFile).exists()

val kitsuneUrl: String = (project.findProperty("kitsuneUrl") as String?)?.trim().orEmpty()
val appVersionName: String = (project.findProperty("versionName") as String?) ?: "1.0.1"
val appVersionCode: Int = (project.findProperty("versionCode") as String?)?.toIntOrNull() ?: 2

android {
    namespace = "moe.kitsune.tv"
    compileSdk = 35

    defaultConfig {
        applicationId = "moe.kitsune.tv"
        minSdk = 23
        targetSdk = 35
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"$kitsuneUrl\"")
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = signingValue("storePassword", "KITSUNE_KEYSTORE_PASSWORD")
                keyAlias = signingValue("keyAlias", "KITSUNE_KEY_ALIAS")
                keyPassword = signingValue("keyPassword", "KITSUNE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        // Don't block release builds on lint findings (TV-only, sideloaded app).
        abortOnError = false
        checkReleaseBuilds = false
    }
}

dependencies {
    val media3 = "1.6.1"
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-ui:$media3")
}
