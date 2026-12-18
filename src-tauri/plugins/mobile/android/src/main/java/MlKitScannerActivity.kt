package app.taskrail.mobilebridge

import android.Manifest
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.Bundle
import android.util.AttributeSet
import android.util.Size
import android.view.MotionEvent
import android.view.View
import android.widget.Button
import android.widget.ImageButton
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.ZoomSuggestionOptions
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 配对扫码页：CameraX 连续取帧交给 ML Kit 离线识别，识别到二维码就用原始文本结束页面。
 * ML Kit 分析整幅预览画面，取景框只是视觉引导，二维码不必正好落在框内。
 */
class MlKitScannerActivity : AppCompatActivity() {
    companion object {
        const val RESULT = "SCAN_RESULT"
        private const val REQUEST_CAMERA = 4101
    }

    private lateinit var preview: PreviewView
    private lateinit var torch: Button
    private val analysis = Executors.newSingleThreadExecutor()
    private lateinit var scanner: BarcodeScanner
    private val delivered = AtomicBoolean(false)
    private var camera: Camera? = null
    private var torchOn = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        setContentView(R.layout.taskrail_scanner)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        preview = findViewById(R.id.scanner_preview)
        preview.setOnTouchListener { view, event ->
            if (event.actionMasked == MotionEvent.ACTION_UP) {
                view.performClick()
                focusAt(event.x, event.y)
            }
            true
        }
        val controls = findViewById<View>(R.id.scanner_controls)
        ViewCompat.setOnApplyWindowInsetsListener(controls) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(controls)
        findViewById<ImageButton>(R.id.scanner_close).setOnClickListener { finish() }
        torch = findViewById(R.id.scanner_torch)
        torch.visibility = if (packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) View.VISIBLE else View.GONE
        torch.setOnClickListener {
            torchOn = !torchOn
            camera?.cameraControl?.enableTorch(torchOn)
            torch.text = if (torchOn) "关闭手电筒" else "打开手电筒"
            torch.isSelected = torchOn
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) start()
        else requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results)
        if (requestCode != REQUEST_CAMERA) return
        if (results.firstOrNull() == PackageManager.PERMISSION_GRANTED) start() else finish()
    }

    private fun focusAt(x: Float, y: Float) {
        val active = camera ?: return
        if (preview.width == 0 || preview.height == 0) return
        val point = preview.meteringPointFactory.createPoint(x, y)
        val focus = FocusMeteringAction.Builder(point, FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE)
            .setAutoCancelDuration(2, TimeUnit.SECONDS)
            .build()
        if (active.cameraInfo.isFocusMeteringSupported(focus)) active.cameraControl.startFocusAndMetering(focus)
    }

    private fun createScanner(active: Camera): BarcodeScanner {
        val options = BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE)
        val maxZoom = minOf(active.cameraInfo.zoomState.value?.maxZoomRatio ?: 1f, 3f)
        if (maxZoom > 1f) {
            val zoom = ZoomSuggestionOptions.Builder { ratio ->
                if (isFinishing || isDestroyed || delivered.get() || ratio !in 1f..maxZoom) {
                    false
                } else {
                    val result = active.cameraControl.setZoomRatio(ratio)
                    result.addListener({
                        if (!isFinishing && !isDestroyed) focusAt(preview.width / 2f, preview.height / 2f)
                    }, ContextCompat.getMainExecutor(this))
                    true
                }
            }.setMaxSupportedZoomRatio(maxZoom).build()
            options.setZoomSuggestionOptions(zoom)
        }
        return BarcodeScanning.getClient(options.build())
    }

    private fun start() {
        val provider = ProcessCameraProvider.getInstance(this)
        provider.addListener({
            if (isFinishing || isDestroyed) return@addListener
            runCatching {
                val instance = provider.get()
                val previewUseCase = Preview.Builder().build().also { it.setSurfaceProvider(preview.surfaceProvider) }
                val lowRam = getSystemService(ActivityManager::class.java).isLowRamDevice
                val size = if (lowRam) Size(1280, 720) else Size(1920, 1080)
                val resolution = ResolutionSelector.Builder()
                    .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                    .setResolutionStrategy(ResolutionStrategy(size, ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
                    .build()
                val analysisUseCase = ImageAnalysis.Builder()
                    .setResolutionSelector(resolution)
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()
                instance.unbindAll()
                val active = instance.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, previewUseCase, analysisUseCase)
                camera = active
                scanner = createScanner(active)
                analysisUseCase.setAnalyzer(analysis, ::analyze)
            }.onFailure { finish() }
        }, ContextCompat.getMainExecutor(this))
    }

    @ExperimentalGetImage
    private fun analyze(proxy: ImageProxy) {
        val media = proxy.image
        if (media == null) { proxy.close(); return }
        val image = InputImage.fromMediaImage(media, proxy.imageInfo.rotationDegrees)
        scanner.process(image)
            .addOnSuccessListener { found -> found.firstNotNullOfOrNull { it.rawValue }?.let(::deliver) }
            .addOnCompleteListener { proxy.close() }
    }

    private fun deliver(value: String) {
        if (!delivered.compareAndSet(false, true)) return
        setResult(RESULT_OK, Intent().putExtra(RESULT, value))
        finish()
    }

    override fun onDestroy() {
        analysis.shutdown()
        if (::scanner.isInitialized) scanner.close()
        super.onDestroy()
    }
}

class ScannerFrame(context: Context, attrs: AttributeSet?) : View(context, attrs) {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)

    override fun onDraw(canvas: Canvas) {
        val density = resources.displayMetrics.density
        val side = minOf(width * 0.76f, height * 0.5f, 320f * density)
        val left = (width - side) / 2f
        val top = (height - side) / 2f
        val right = left + side
        val bottom = top + side
        paint.style = Paint.Style.FILL
        paint.color = Color.argb(150, 0, 0, 0)
        canvas.drawRect(0f, 0f, width.toFloat(), top, paint)
        canvas.drawRect(0f, bottom, width.toFloat(), height.toFloat(), paint)
        canvas.drawRect(0f, top, left, bottom, paint)
        canvas.drawRect(right, top, width.toFloat(), bottom, paint)
        paint.style = Paint.Style.STROKE
        paint.color = Color.WHITE
        paint.strokeWidth = 3 * density
        paint.strokeCap = Paint.Cap.ROUND
        paint.strokeJoin = Paint.Join.ROUND
        val length = 24 * density
        val corners = Path().apply {
            moveTo(left, top + length); lineTo(left, top); lineTo(left + length, top)
            moveTo(right - length, top); lineTo(right, top); lineTo(right, top + length)
            moveTo(left, bottom - length); lineTo(left, bottom); lineTo(left + length, bottom)
            moveTo(right - length, bottom); lineTo(right, bottom); lineTo(right, bottom - length)
        }
        canvas.drawPath(corners, paint)
    }
}
