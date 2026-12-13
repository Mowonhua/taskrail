package app.taskrail.mobilebridge

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.plugin.Invoke
import java.io.File
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

private const val KEY_ALIAS = "app.taskrail.mobile.topic-connections.v1"
private const val PROVIDER = "AndroidKeyStore"
private const val TRANSFORMATION = "AES/GCM/NoPadding"
private const val IV_BYTES = 12
private const val TAG_BITS = 128

internal class ConnectionVault(private val context: Context) {
    private val file get() = File(context.noBackupFilesDir, "topic-connections.gcm")

    private fun key(create: Boolean): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        if (store.containsAlias(KEY_ALIAS)) return store.getKey(KEY_ALIAS, null) as SecretKey
        check(create)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
            .apply { init(spec) }.generateKey()
    }

    private fun run(invoke: Invoke, action: () -> String?) {
        thread {
            try {
                val result = action()
                if (result == null) invoke.resolve() else invoke.resolveObject(result)
            } catch (_: Exception) {
                invoke.reject("无法安全读写服务连接。")
            }
        }
    }

    fun load(invoke: Invoke) = run(invoke) {
        val bytes = try {
            Files.readAllBytes(file.toPath())
        } catch (_: NoSuchFileException) {
            return@run null
        }
        check(bytes.size > IV_BYTES + TAG_BITS / 8)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(TAG_BITS, bytes, 0, IV_BYTES))
        val snapshot = cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES)
        Base64.encodeToString(snapshot, Base64.NO_WRAP)
    }

    fun save(invoke: Invoke) = run(invoke) {
        val snapshot = Base64.decode(invoke.getArgs().getString("snapshot"), Base64.NO_WRAP)
        check(snapshot.isNotEmpty())
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        check(cipher.iv.size == IV_BYTES)
        val encrypted = cipher.doFinal(snapshot)
        val target = file
        val staged = File.createTempFile("connections", ".tmp", context.noBackupFilesDir)
        try {
            staged.outputStream().use {
                it.write(cipher.iv)
                it.write(encrypted)
                it.fd.sync()
            }
            Files.move(staged.toPath(), target.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            staged.delete()
        }
        null
    }

    fun clear(invoke: Invoke) = run(invoke) {
        Files.deleteIfExists(file.toPath())
        null
    }
}
