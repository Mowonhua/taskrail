package app.taskrail.mobilebridge

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

internal data class AndroidUpdateCandidate(
    val version: String,
    val body: String,
    val url: String,
    val size: Long,
    val sha256: String
) {
    fun verifyFile(file: File, ensureCurrent: () -> Unit) {
        check(file.isFile && file.length() == size) { "安装包大小不匹配" }
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val bytes = ByteArray(64 * 1024)
            while (true) {
                ensureCurrent()
                val count = input.read(bytes)
                if (count < 0) break
                digest.update(bytes, 0, count)
            }
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        check(actual == sha256) { "安装包 SHA-256 校验失败" }
    }
}

internal object AndroidUpdateRules {
    private const val channels = "https://raw.githubusercontent.com/Mowonhua/taskrail/updates/android"
    private const val downloads = "https://github.com/Mowonhua/taskrail/releases/download"
    private val semver = Regex("""(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)(?:\.(0|[1-9]\d?))?)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?""")

    private fun version(value: String): List<Int> {
        val parts = semver.matchEntire(value)?.groupValues ?: error("Android 版本格式无效")
        val stage = listOf("alpha", "beta", "rc", "").indexOf(parts[4])
        return parts.slice(1..3).map { it.toInt() } + stage + (parts[5].toIntOrNull() ?: -1)
    }

    private fun isPreview(value: String) = '-' in value.substringBefore('+')

    fun channelUrl(current: String): String {
        return if (isPreview(current)) "$channels/preview.json" else "$channels/stable.json"
    }

    fun isNewer(candidate: String, current: String): Boolean {
        val next = version(candidate)
        val installed = version(current)
        for (index in next.indices) {
            if (next[index] != installed[index]) return next[index] > installed[index]
        }
        return false
    }

    fun readManifest(json: String, current: String): AndroidUpdateCandidate? {
        try {
            val manifest = JSONObject(json)
            val version = manifest.getString("version")
            check(isPreview(current) || !isPreview(version)) { "正式频道不能提供预发布版本" }
            val apk = manifest.getJSONObject("platforms").getJSONObject("android-aarch64")
            val url = apk.getString("url")
            val path = url.replace("%2B", "+", ignoreCase = true)
            val name = "Taskrail-$version-arm64.apk"
            check(path == "$downloads/v$version/$name" || path == "$downloads/android-v$version/$name") {
                "Android 安装包下载地址无效"
            }
            val size = when (val bytes = apk.get("size")) {
                is Int -> bytes.toLong()
                is Long -> bytes
                else -> error("安装包大小无效")
            }
            check(size > 0) { "安装包大小无效" }
            val sha256 = apk.getString("sha256")
            check(sha256.matches(Regex("[0-9a-f]{64}"))) { "安装包摘要无效" }
            val notes = manifest.getString("notes")
            if (!isNewer(version, current)) return null
            return AndroidUpdateCandidate(version, notes, url, size, sha256)
        } catch (error: JSONException) {
            throw IllegalArgumentException("Android 更新清单无效", error)
        }
    }
}
