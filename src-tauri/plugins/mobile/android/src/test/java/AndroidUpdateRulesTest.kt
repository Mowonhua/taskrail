package app.taskrail.mobilebridge

import org.junit.Assert.*
import org.junit.Test
import java.io.File

class AndroidUpdateRulesTest {
    private val base = "https://github.com/Mowonhua/taskrail/releases/download"
    private val hash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"

    private fun manifest(version: String = "0.9.2", tag: String = "android-v$version"): String = """
        {"version":"$version","notes":"Notes","pub_date":"2026-12-18T00:00:00Z","platforms":{
          "android-aarch64":{"url":"$base/$tag/Taskrail-$version-arm64.apk","size":3,"sha256":"$hash"}}}
    """

    @Test fun selectsChannelByInstalledVersion() {
        val root = "https://raw.githubusercontent.com/Mowonhua/taskrail/updates/android"
        assertEquals("$root/stable.json", AndroidUpdateRules.channelUrl("0.9.1+build-1"))
        assertEquals("$root/preview.json", AndroidUpdateRules.channelUrl("0.9.2-beta.1"))
        assertThrows(IllegalStateException::class.java) {
            AndroidUpdateRules.readManifest(manifest("0.9.2-beta.1"), "0.9.1")
        }
    }

    @Test fun comparesPatchAndPreviewVersionsNumerically() {
        val versions = listOf("0.9.9", "0.10.0-alpha", "0.10.0-alpha.0", "0.10.0-beta.2",
            "0.10.0-beta.10", "0.10.0-rc.1", "0.10.0", "0.10.1")
        for ((installed, next) in versions.zipWithNext()) {
            assertTrue(AndroidUpdateRules.isNewer(next, installed))
            assertFalse(AndroidUpdateRules.isNewer(installed, next))
        }
        assertFalse(AndroidUpdateRules.isNewer("0.9.2+build", "0.9.2"))
        assertEquals("0.9.2", AndroidUpdateRules.readManifest(manifest(), "0.9.2-rc.1")!!.version)
        assertNull(AndroidUpdateRules.readManifest(manifest(), "0.9.2"))
        assertNull(AndroidUpdateRules.readManifest(manifest(), "0.10.0"))
    }

    @Test fun acceptsOnlyJointAndAndroidDownloadsForSameVersion() {
        for (tag in listOf("v0.9.2", "android-v0.9.2")) {
            val release = AndroidUpdateRules.readManifest(manifest(tag = tag), "0.9.1")!!
            assertEquals("Notes", release.body)
            assertEquals("$base/$tag/Taskrail-0.9.2-arm64.apk", release.url)
            assertEquals(3L, release.size)
            assertEquals(hash, release.sha256)
        }
        for (bad in listOf("[]", "{}", manifest(tag = "windows-v0.9.2"), manifest(tag = "v0.9.1"),
            manifest().replace("https:", "http:"), manifest().replace("taskrail/", "elsewhere/"),
            manifest().replace("-arm64.apk", "-x86.apk"), manifest().replace(hash, "invalid"),
            manifest().replace("android-aarch64", "windows-x86_64"), manifest().replace(":3,", ":0,"),
            manifest().replace(":3,", ":3.5,"))) {
            assertThrows(Exception::class.java) { AndroidUpdateRules.readManifest(bad, "0.9.1") }
        }
    }

    @Test fun detectsSameSizeCorruptionAndHonorsCancellation() {
        val release = AndroidUpdateRules.readManifest(manifest(), "0.9.1")!!
        val file = File.createTempFile("taskrail-", ".apk")
        try {
            file.writeText("abc")
            release.verifyFile(file) {}
            assertThrows(InterruptedException::class.java) { release.verifyFile(file) { throw InterruptedException() } }
            file.writeText("abd")
            assertThrows(IllegalStateException::class.java) { release.verifyFile(file) {} }
            file.writeText("ab")
            assertThrows(IllegalStateException::class.java) { release.verifyFile(file) {} }
        } finally {
            file.delete()
        }
    }
}
