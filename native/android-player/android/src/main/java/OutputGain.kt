package app.bilimusic.player

// Renders the Rust gain plan; does not decide LUFS targets or measure audio.
class OutputGain {
    private var enabled = false
    private var revision = -1L
    private var gainDb = 0.0
    private var from = 0.0
    private var target = 0.0
    private var began = 0L

    fun configure(
        value: Boolean,
        version: Long,
    ): Boolean {
        if (version < revision) return false
        enabled = value
        revision = version
        return true
    }

    fun plan(
        db: Double,
        version: Long? = null,
    ): Boolean {
        if (version != null) {
            if (version < revision) return false
            revision = version
        }
        gainDb = if (db.isFinite()) db.coerceIn(-80.0, 6.0) else 0.0
        return true
    }

    fun current(now: Long): Double = from + (target - from) * ((now - began) / 300.0).coerceIn(0.0, 1.0)

    fun transition(
        now: Long,
        smooth: Boolean,
    ) {
        val next = if (enabled) gainDb else 0.0
        from = if (smooth) current(now) else next
        target =
            next
        began = now
    }

    fun active(now: Long): Boolean = now < began + 300 && from != target

    fun level(
        volume: Float,
        duck: Float,
        now: Long,
    ): Float {
        val normalized = normalizedLevel(volume, now)
        return (normalized.coerceAtMost(1.0) * duck.coerceIn(0f, 1f)).toFloat()
    }

    fun boostMillibels(
        volume: Float,
        duck: Float,
        now: Long,
    ): Int {
        val normalized = normalizedLevel(volume, now)
        if (duck < .999f || normalized <= 1.0) return 0
        val boostDb = (20.0 * Math.log10(normalized)).coerceIn(0.0, 6.0)
        return Math.round(boostDb * 100.0).toInt()
    }

    private fun normalizedLevel(
        volume: Float,
        now: Long,
    ): Double = volume.coerceIn(0f, 1f) * Math.pow(10.0, current(now) / 20.0)
}
