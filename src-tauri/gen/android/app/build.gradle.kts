import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// Tauri 默认忽略预发布标识，同一补丁的测试包会无法升级到正式版。
fun taskrailVersionCode(version: String): Int {
    val match = Regex("""(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.(0|[1-9]\d?))?)?(?:\+[\w.-]+)?""")
        .matchEntire(version) ?: error("Android 预发布版本须使用 alpha、beta 或 rc，可附加 .0 至 .99")
    val (major, minor, patch) = match.groupValues.slice(1..3).map { it.toInt() }
    require(major <= 20 && minor <= 99 && patch <= 999) { "版本超出 Android 构建号可编码范围" }
    val stage = when (match.groupValues[4]) {
        "alpha" -> 0
        "beta" -> 200
        "rc" -> 400
        else -> 999
    }
    val iteration = match.groupValues[5].toIntOrNull()?.plus(1) ?: 0
    return major * 100_000_000 + minor * 1_000_000 + patch * 1_000 + stage + iteration
}

android {
    compileSdk = 37
    namespace = "app.taskrail.mobile"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "app.taskrail.mobile"
        minSdk = 26
        targetSdk = 37
        val version = tauriProperties.getProperty("tauri.android.versionName", "0.0.0")
        versionName = version
        versionCode = taskrailVersionCode(version)
    }
    // TASKRAIL_SIGNING：密钥与密码只从仓库外的文件读取。
    val taskrailKeystore = System.getenv("TASKRAIL_ANDROID_KEYSTORE")
    if (!taskrailKeystore.isNullOrBlank()) {
        signingConfigs.create("taskrailRelease") {
            storeFile = file(taskrailKeystore)
            keyAlias = System.getenv("TASKRAIL_ANDROID_KEY_ALIAS") ?: "taskrail"
            val passwordFile = requireNotNull(System.getenv("TASKRAIL_ANDROID_PASSWORD_FILE")) { "Missing Android signing password file" }
            val password = file(passwordFile).readText().trim()
            storePassword = password
            keyPassword = password
        }
    }

    buildTypes {
        getByName("debug") {
            // TASKRAIL_DEBUG_SIGNING：验收包与正式包使用同一签名，可保留数据升级。
            if (!taskrailKeystore.isNullOrBlank()) signingConfig = signingConfigs.getByName("taskrailRelease")
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            if (!taskrailKeystore.isNullOrBlank()) signingConfig = signingConfigs.getByName("taskrailRelease")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
