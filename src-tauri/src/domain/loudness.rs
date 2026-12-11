//! Content-level metadata and the shared playback loudness policy.
use serde::{Deserialize, Serialize};

pub const DESCRIPTOR_VERSION: u32 = 1;
pub const TARGET_LUFS: f64 = -19.0;
pub const PEAK_CEILING_DBTP: f64 = -1.0;
const MAX_BOOST_DB: f64 = 6.0;
// Bilibili reports a content-level peak; measured cross-rendition AAC delta is up to +0.6 dB.
// Keep boosted peaks at <= -2.0 dBTP predicted (<= -1.4 dBTP actual) for zero inter-sample clipping.
const BOOST_CEILING_DBTP: f64 = -2.0;

pub const LOCAL_HISTORY_CAPACITY: usize = 6;
pub const LOCAL_MIN_LUFS: f64 = -22.0;
pub const LOCAL_MAX_LUFS: f64 = -13.5;
pub const LOCAL_MAX_WEIGHT: f64 = 0.75;
pub const LOCAL_PRIOR_STRENGTH: f64 = 1.5;
pub const LOCAL_MAX_STEP_DB: f64 = 1.2;
pub const LOCAL_QUANTILE: f64 = 0.35;
pub const LOCAL_DISPERSION_K: f64 = 0.25;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoudnessMode {
    #[default]
    Off,
    Global,
    Local,
}

impl LoudnessMode {
    pub fn is_enabled(self) -> bool {
        self != Self::Off
    }
}

pub fn window_weight(distance: usize) -> f64 {
    const WEIGHTS: [f64; LOCAL_HISTORY_CAPACITY + 1] = [0.60, 1.0, 0.85, 0.70, 0.55, 0.40, 0.25];
    WEIGHTS.get(distance).copied().unwrap_or(0.0)
}

pub fn resolve_local_target_lufs(samples: &[(f64, f64)], previous_target: Option<f64>) -> f64 {
    let mut samples: Vec<_> = samples
        .iter()
        .copied()
        .filter(|(lufs, weight)| {
            lufs.is_finite() && (-70.0..=6.0).contains(lufs) && weight.is_finite() && *weight > 0.0
        })
        .map(|(lufs, weight)| (lufs.clamp(LOCAL_MIN_LUFS, LOCAL_MAX_LUFS), weight))
        .collect();
    samples.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total_weight: f64 = samples.iter().map(|sample| sample.1).sum();
    // Scale only when the sum overflows, preserving the relative weights.
    let scale = if total_weight.is_finite() {
        1.0
    } else {
        samples.iter().map(|sample| sample.1).fold(0.0, f64::max)
    };
    let scaled_total: f64 = samples.iter().map(|sample| sample.1 / scale).sum();
    let cutoff = LOCAL_QUANTILE * scaled_total;
    let mut cumulative = 0.0;
    let mut stat = TARGET_LUFS;
    for (index, &(lufs, weight)) in samples.iter().enumerate() {
        cumulative += weight / scale;
        if cumulative >= cutoff {
            stat = lufs;
            if cumulative == cutoff
                && let Some(&(next, _)) = samples.get(index + 1)
            {
                stat = (lufs + next) / 2.0;
            }
            break;
        }
    }
    let wmad = if samples.len() < 2 {
        0.0
    } else {
        // Normalize before multiplying by the deviation to keep the sum finite.
        samples
            .iter()
            .map(|&(lufs, weight)| (weight / scale / scaled_total) * (lufs - stat).abs())
            .sum()
    };
    let disp_gate = 1.0 / (1.0 + LOCAL_DISPERSION_K * wmad);
    let lambda = if total_weight.is_finite() {
        LOCAL_MAX_WEIGHT * disp_gate * (total_weight / (total_weight + LOCAL_PRIOR_STRENGTH))
    } else {
        LOCAL_MAX_WEIGHT * disp_gate
    };
    let blended = (1.0 - lambda) * TARGET_LUFS + lambda * stat;
    let stepped = previous_target
        .filter(|prev| prev.is_finite() && (LOCAL_MIN_LUFS..=LOCAL_MAX_LUFS).contains(prev))
        .map_or(blended, |prev| {
            prev + (blended - prev).clamp(-LOCAL_MAX_STEP_DB, LOCAL_MAX_STEP_DB)
        });
    stepped.clamp(LOCAL_MIN_LUFS, LOCAL_MAX_LUFS)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessDescriptor {
    pub bvid: String,
    pub cid: i64,
    pub integrated_lufs: f64,
    pub true_peak_dbtp: Option<f64>,
    pub measured_at: u64,
    pub version: u32,
}
impl LoudnessDescriptor {
    pub fn from_volume(bvid: &str, cid: i64, volume: &serde_json::Value) -> Option<Self> {
        let descriptor = Self {
            bvid: bvid.into(),
            cid,
            integrated_lufs: volume["measured_i"].as_f64()?,
            true_peak_dbtp: volume["measured_tp"]
                .as_f64()
                .filter(|v| v.is_finite() && (-120.0..=20.0).contains(v)),
            measured_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            version: DESCRIPTOR_VERSION,
        };
        descriptor.valid_for(bvid, cid).then_some(descriptor)
    }
    pub fn valid_for(&self, bvid: &str, cid: i64) -> bool {
        self.version == DESCRIPTOR_VERSION
            && self.bvid == bvid
            && self.cid == cid
            && cid > 0
            && self.integrated_lufs.is_finite()
            && (-70.0..=0.0).contains(&self.integrated_lufs)
    }

    /// Peak-safe maximum output loudness this track can reach under the boost ceiling policy.
    pub fn achievable_lufs(&self) -> f64 {
        let peak = self
            .true_peak_dbtp
            .filter(|v| v.is_finite() && (-120.0..=20.0).contains(v));
        let boost_headroom = peak.map_or(0.0, |peak| {
            MAX_BOOST_DB.min((BOOST_CEILING_DBTP - peak).max(0.0))
        });
        self.integrated_lufs + boost_headroom
    }

    /// Positive compensation uses only available player volume headroom.
    pub fn gain_db(&self) -> f64 {
        self.gain_db_for_target(TARGET_LUFS)
    }

    pub fn gain_db_for_target(&self, target_lufs: f64) -> f64 {
        let target_gain = target_lufs - self.integrated_lufs;
        let peak = self
            .true_peak_dbtp
            .filter(|v| v.is_finite() && (-120.0..=20.0).contains(v));
        let Some(peak) = peak else {
            return target_gain.min(0.0);
        };
        if target_gain <= 0.0 {
            return target_gain.min(PEAK_CEILING_DBTP - peak);
        }
        // Quiet tracks are never attenuated below 0 dB; boost only within verified peak headroom.
        target_gain
            .min(MAX_BOOST_DB)
            .min((BOOST_CEILING_DBTP - peak).max(0.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn achievable_loudness_respects_peak_headroom_and_boost_limit() {
        for (integrated_lufs, true_peak_dbtp, expected) in [
            (-10.0, Some(-1.0), -10.0),
            (-24.0, Some(-5.0), -21.0),
            (-24.0, Some(-12.0), -18.0),
            (-24.0, None, -24.0),
            (-24.0, Some(f64::NAN), -24.0),
            (-24.0, Some(-121.0), -24.0),
        ] {
            let descriptor = LoudnessDescriptor {
                bvid: "BVtest".into(),
                cid: 1,
                integrated_lufs,
                true_peak_dbtp,
                measured_at: 0,
                version: DESCRIPTOR_VERSION,
            };
            assert_eq!(descriptor.achievable_lufs(), expected);
        }
    }

    #[test]
    fn local_loudness_weights_current_and_six_played_tracks() {
        assert_eq!(
            std::array::from_fn::<_, 8, _>(window_weight),
            [0.60, 1.0, 0.85, 0.70, 0.55, 0.40, 0.25, 0.0]
        );
        assert_eq!(window_weight(usize::MAX), 0.0);
        let cold_start = resolve_local_target_lufs(&[(-13.5, window_weight(0))], None);
        assert!((cold_start - (-19.0 + 0.75 * (0.60 / 2.10) * 5.5)).abs() < 1e-10);
    }

    #[test]
    fn local_loudness_filters_invalid_samples_and_clamps_achievable_values() {
        assert_eq!(resolve_local_target_lufs(&[], None), TARGET_LUFS);
        let invalid = [
            (f64::NAN, 1.0),
            (-71.0, 1.0),
            (6.1, 1.0),
            (-14.0, f64::INFINITY),
            (-14.0, 0.0),
            (-14.0, -1.0),
        ];
        assert_eq!(resolve_local_target_lufs(&invalid, None), TARGET_LUFS);
        assert_eq!(
            resolve_local_target_lufs(&[(6.0, 1.0), (-70.0, 1.0)], None),
            resolve_local_target_lufs(&[(-13.5, 1.0), (-22.0, 1.0)], None)
        );
    }

    #[test]
    fn local_loudness_averages_the_quantile_boundary_and_blends_with_global_prior() {
        let samples = [(-14.0, 13.0), (-22.0, 7.0)];
        let expected = TARGET_LUFS + 0.75 / (1.0 + 0.25 * 4.0) * (20.0 / 21.5);
        assert!((resolve_local_target_lufs(&samples, None) - expected).abs() < 1e-10);
    }

    #[test]
    fn local_loudness_reduces_local_weight_as_dispersion_increases() {
        let homogeneous = [(-14.0, 1.0); 4];
        let mixed = [(-22.0, 1.0), (-14.0, 1.0), (-13.5, 1.0), (-13.5, 1.0)];
        let homogeneous_target = resolve_local_target_lufs(&homogeneous, None);
        let mixed_target = resolve_local_target_lufs(&mixed, None);
        assert!(mixed_target > TARGET_LUFS);
        assert!(homogeneous_target - mixed_target > 0.9);
    }

    #[test]
    fn local_loudness_resists_one_extreme_quiet_outlier() {
        let samples = [(-70.0, 1.0), (-14.0, 1.0), (-14.0, 1.0), (-14.0, 1.0)];
        assert!(resolve_local_target_lufs(&samples, None) > -17.2);
    }

    #[test]
    fn local_loudness_keeps_large_weights_finite() {
        let expected = TARGET_LUFS - 3.0 * 0.75 / (1.0 + 0.25 * 4.25);
        for weight in [f64::MAX / 2.0, f64::MAX] {
            let samples = [(-22.0, weight), (-13.5, weight)];
            assert!((resolve_local_target_lufs(&samples, None) - expected).abs() < 1e-10);
        }
    }

    #[test]
    fn local_loudness_limits_steps_from_valid_previous_targets() {
        assert_eq!(
            resolve_local_target_lufs(&[(-13.5, 1.0)], Some(-22.0)),
            -20.8
        );
        assert_eq!(resolve_local_target_lufs(&[], Some(-16.0)), -17.2);
        assert_eq!(resolve_local_target_lufs(&[], Some(-13.4)), TARGET_LUFS);
    }

    #[test]
    fn gain_policy_matches_shared_cases() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/loudness.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let descriptor = LoudnessDescriptor::from_volume("BVtest", 1, &case["volume"]);
            let actual = descriptor.as_ref().map(|v| v.gain_db()).unwrap_or(0.0);
            assert!(
                (actual - case["gainDb"].as_f64().unwrap()).abs() < 1e-9,
                "{case}: {actual}"
            );
        }
    }
    #[test]
    fn nonfinite_unknown_versions_and_wrong_content_cannot_apply_gain() {
        let mut d =
            LoudnessDescriptor::from_volume("BVtest", 1, &serde_json::json!({"measured_i":-9.0}))
                .unwrap();
        assert!(!d.valid_for("BVtest", 2));
        assert!(!d.valid_for("BVother", 1));
        d.version += 1;
        assert!(!d.valid_for("BVtest", 1));
        d.version = DESCRIPTOR_VERSION;
        for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, 1.0, -71.0] {
            d.integrated_lufs = invalid;
            assert!(!d.valid_for("BVtest", 1));
        }
    }
}
