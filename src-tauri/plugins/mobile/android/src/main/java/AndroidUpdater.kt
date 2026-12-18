package app.taskrail.mobilebridge

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.URL
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

private const val requestAttempts = 3
private const val retryDelayMillis = 600L
/** 解析 206 响应 `Content-Range` 起始偏移的匹配式。 */
private val contentRangePattern = Regex("""bytes (\d+)-""")

internal data class AndroidUpdateCandidate(val version: String, val body: String, val url: String, val size: Long)

private class DownloadSession(val file: File) {
    var received = 0L
    var etag: String? = null
}

internal object AndroidUpdateRules {
    private val stableTag = Regex("""(?:android-)?v(\d+\.\d+\.\d+)""")

    private fun version(value: String): List<Long>? {
        val match = Regex("^v?(\\d+)\\.(\\d+)\\.(\\d+)$").matchEntire(value) ?: return null
        return match.groupValues.drop(1).map { it.toLongOrNull() ?: return null }
    }

    fun isNewer(candidate: String, current: String): Boolean {
        val next = version(candidate) ?: return false
        val installed = version(current) ?: return false
        for (index in next.indices) {
            if (next[index] != installed[index]) return next[index] > installed[index]
        }
        return false
    }

    fun selectRelease(releases: String, current: String): AndroidUpdateCandidate? {
        val entries = JSONArray(releases)
        var selected: AndroidUpdateCandidate? = null
        for (index in 0 until entries.length()) {
            val release = entries.getJSONObject(index)
            val tag = release.optString("tag_name")
            val version = stableTag.matchEntire(tag)?.groupValues?.get(1) ?: continue
            if (release.optBoolean("draft") || release.optBoolean("prerelease") || !isNewer(version, current)) continue
            if (selected != null && !isNewer(version, selected.version)) continue
            val assets = release.optJSONArray("assets") ?: continue
            for (assetIndex in 0 until assets.length()) {
                val asset = assets.getJSONObject(assetIndex)
                val name = asset.optString("name").lowercase()
                val url = asset.optString("browser_download_url")
                if (!name.endsWith(".apk") || !(name.contains("arm64") || name.contains("aarch64"))) continue
                if (!url.startsWith("https://github.com/Mowonhua/taskrail/releases/download/$tag/") || asset.optLong("size") <= 0) continue
                selected = AndroidUpdateCandidate(version, release.optString("body"), url, asset.getLong("size"))
                break
            }
        }
        return selected
    }
}

internal class AndroidUpdater(private val activity: Activity, private val progress: (JSObject) -> Unit) {
    private val worker = Executors.newSingleThreadExecutor()
    private val cache = File(activity.cacheDir, "updates").apply {
        mkdirs()
        listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 24 * 60 * 60 * 1000L }?.forEach { it.delete() }
    }
    private var generation = 0L
    private var pending: Invoke? = null
    private var candidate: AndroidUpdateCandidate? = null
    private var downloaded: File? = null
    private val handedOff = mutableSetOf<File>()
    @Volatile private var connection: HttpsURLConnection? = null

    fun check(invoke: Invoke) {
        run(invoke) { token ->
            val current = installed().versionName ?: error("无法读取当前版本")
            val json = request("https://api.github.com/repos/Mowonhua/taskrail/releases?per_page=30", token) { response, status ->
                check(status == 200) { "更新服务器返回 HTTP $status" }
                response.inputStream.bufferedReader().use { reader ->
                    val body = StringBuilder()
                    val characters = CharArray(8192)
                    while (true) {
                        val count = reader.read(characters)
                        if (count < 0) break
                        ensureCurrent(token)
                        check(body.length + count <= 4_000_000) { "更新响应过大" }
                        body.append(characters, 0, count)
                    }
                    body.toString()
                }
            }
            val release = AndroidUpdateRules.selectRelease(json, current)
            finish(token, invoke) {
                downloaded?.takeUnless { it in handedOff }?.delete()
                downloaded = null
                candidate = release
                invoke.resolve(JSObject().apply {
                    put("available", release != null); put("currentVersion", current)
                    release?.let { put("version", it.version); put("body", it.body) }
                })
            }
        }
    }
    fun download(invoke: Invoke) {
        val release = synchronized(this) { candidate }
        if (release == null) { invoke.reject("请先检查更新"); return }
        run(invoke) { token ->
            val file = File.createTempFile("update-", ".apk", cache)
            try {
                val size = downloadTo(file, release, token, invoke)
                validate(file, release)
                finish(token, invoke, { file.delete() }) {
                    downloaded?.takeUnless { it in handedOff }?.delete()
                    downloaded = file
                    progress(progressResult(size, release.size))
                    invoke.resolve(progressResult(size, release.size))
                }
            } catch (error: Exception) {
                file.delete()
                throw error
            }
        }
    }
    private fun downloadTo(file: File, release: AndroidUpdateCandidate, token: Long, invoke: Invoke): Long {
        val session = DownloadSession(file)
        return request(
            release.url,
            token,
            prepare = { connection ->
                session.received = file.length()
                val etag = session.etag
                if (session.received > 0 && etag != null) {
                    connection.setRequestProperty("Range", "bytes=${session.received}-")
                    connection.setRequestProperty("If-Range", etag)
                }
            },
        ) { response, status ->
            val resumed = status == 206
            check(status == 200 || resumed) { "更新服务器返回 HTTP $status" }
            if (resumed) {
                check(contentRangeOffset(response) == session.received) { "更新续传位置不匹配" }
            } else {
                // 服务端忽略 Range 或资源已变化：丢弃旧字节，从零重写。
                session.received = 0L
            }
            response.getHeaderField("ETag")?.takeIf { it.isNotBlank() }?.let { session.etag = it }
            var lastProgress = 0L
            response.inputStream.use { input ->
                FileOutputStream(file, resumed).use { output ->
                    val bytes = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(bytes)
                        if (count < 0) break
                        ensureCurrent(token)
                        check(session.received + count <= release.size) { "安装包大小不匹配" }
                        output.write(bytes, 0, count)
                        session.received += count
                        val now = System.currentTimeMillis()
                        if (now - lastProgress >= 200) {
                            lastProgress = now
                            publishProgress(token, invoke, session.received, release.size)
                        }
                    }
                }
            }
            check(session.received == release.size) { "安装包下载不完整" }
            session.received
        }
    }
    /** 解析 206 响应 `Content-Range` 的起始偏移；缺失或格式非法时返回 -1，触发续传位置校验失败。 */
    private fun contentRangeOffset(response: HttpsURLConnection): Long {
        val header = response.getHeaderField("Content-Range") ?: return -1L
        return contentRangePattern.find(header)?.groupValues?.getOrNull(1)?.toLongOrNull() ?: -1L
    }
    private fun publishProgress(token: Long, invoke: Invoke, received: Long, total: Long) {
        activity.runOnUiThread {
            synchronized(this) {
                if (generation == token && pending === invoke) progress(progressResult(received, total))
            }
        }
    }
    @Synchronized fun install(invoke: Invoke) {
        if (pending != null) { invoke.reject("更新操作正在进行"); return }
        val file = downloaded
        val release = candidate
        if (file == null || release == null) { invoke.reject("请先下载更新"); return }
        try {
            validate(file, release)
            if (!activity.packageManager.canRequestPackageInstalls()) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
                invoke.resolve(JSObject().apply { put("status", "permission-required") })
                return
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
            handedOff.add(file)
            invoke.resolve(JSObject().apply { put("status", "installer-opened") })
        } catch (error: Exception) { invoke.reject(error.message ?: "无法打开安装器") }
    }
    @Synchronized fun close() {
        generation += 1
        connection?.disconnect()
        connection = null
        pending?.reject("更新操作已取消")
        pending = null
        candidate = null
        downloaded?.takeUnless { it in handedOff }?.delete()
        downloaded = null
    }

    fun destroy() { close(); worker.shutdownNow() }

    @Synchronized private fun run(invoke: Invoke, action: (Long) -> Unit) {
        if (pending != null) { invoke.reject("更新操作正在进行"); return }
        generation += 1
        val token = generation
        pending = invoke
        worker.execute {
            try { action(token) }
            catch (error: Exception) {
                finish(token, invoke) { invoke.reject(error.message ?: "更新失败") }
            }
        }
    }

    private fun finish(token: Long, invoke: Invoke, stale: () -> Unit = {}, action: () -> Unit) {
        activity.runOnUiThread {
            synchronized(this) {
                if (generation != token || pending !== invoke) { stale(); return@runOnUiThread }
                pending = null
                try { action() }
                catch (error: Exception) { invoke.reject(error.message ?: "更新失败") }
            }
        }
    }

    @Synchronized private fun ensureCurrent(token: Long) {
        check(generation == token && pending != null) { "更新操作已取消" }
    }

    private fun <T> request(
        address: String,
        token: Long,
        prepare: (HttpsURLConnection) -> Unit = {},
        read: (HttpsURLConnection, Int) -> T,
    ): T {
        var failure: Exception? = null
        for (round in 0 until requestAttempts) {
            ensureCurrent(token)
            try {
                return attemptOnce(address, token, prepare, read)
            } catch (error: IOException) {
                failure = error
                ensureCurrent(token)
                if (round < requestAttempts - 1) Thread.sleep(retryDelayMillis * (round + 1))
            }
        }
        throw failure ?: IOException("更新请求失败")
    }
    /** 手动跟随 HTTPS 重定向，防止资产地址跳转到明文连接；每跳均可由 close 中断。 */
    private fun <T> attemptOnce(
        address: String,
        token: Long,
        prepare: (HttpsURLConnection) -> Unit,
        read: (HttpsURLConnection, Int) -> T,
    ): T {
        var url = URL(address)
        repeat(6) {
            ensureCurrent(token)
            check(url.protocol == "https") { "更新仅允许 HTTPS" }
            val response = url.openConnection() as HttpsURLConnection
            synchronized(this) { ensureCurrent(token); connection = response }
            try {
                response.connectTimeout = 20_000
                response.readTimeout = 30_000
                response.instanceFollowRedirects = false
                response.setRequestProperty("User-Agent", "Taskrail-Android")
                response.setRequestProperty("Accept", if (url.host == "api.github.com") "application/vnd.github+json" else "application/octet-stream")
                prepare(response)
                val status = response.responseCode
                if (status in listOf(301, 302, 303, 307, 308)) {
                    url = URL(url, response.getHeaderField("Location") ?: error("更新重定向无效"))
                } else {
                    return read(response, status)
                }
            } finally {
                response.disconnect()
                synchronized(this) { if (connection === response) connection = null }
            }
        }
        error("更新重定向过多")
    }

    private fun progressResult(received: Long, total: Long) = JSObject().apply {
        put("downloadedBytes", received); put("totalBytes", total)
    }

    @Suppress("DEPRECATION")
    private fun installed(): PackageInfo = activity.packageManager.getPackageInfo(activity.packageName, signatureFlags())

    @Suppress("DEPRECATION")
    private fun signatureFlags(): Int = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES

    @Suppress("DEPRECATION")
    private fun signatures(info: PackageInfo): Set<String> {
        val values = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
        return values?.map { it.toCharsString() }?.toSet().orEmpty()
    }

    @Suppress("DEPRECATION")
    private fun validate(file: File, release: AndroidUpdateCandidate) {
        check(file.isFile && file.length() == release.size) { "安装包文件无效" }
        val archive = activity.packageManager.getPackageArchiveInfo(file.absolutePath, signatureFlags()) ?: error("无法读取安装包")
        val current = installed()
        check(archive.packageName == activity.packageName) { "安装包应用标识不匹配" }
        check(archive.versionName == release.version && AndroidUpdateRules.isNewer(release.version, current.versionName ?: "")) { "安装包版本不匹配" }
        val nextCode = if (Build.VERSION.SDK_INT >= 28) archive.longVersionCode else archive.versionCode.toLong()
        val currentCode = if (Build.VERSION.SDK_INT >= 28) current.longVersionCode else current.versionCode.toLong()
        check(nextCode > currentCode) { "安装包版本号未递增" }
        val trusted = signatures(current)
        check(trusted.isNotEmpty() && signatures(archive) == trusted) { "安装包签名不匹配" }
    }
}

/** 独立 provider 类型让 Android 稳定创建更新文件提供器，只暴露 updates 缓存子目录。 */
class UpdateFileProvider : FileProvider()
