use super::{Conflict, Decision, Evidence, Relation};
use image::{
    GrayImage,
    imageops::{FilterType, resize},
};

#[derive(Clone, Copy, Debug, Default)]
pub struct Preview {
    pub duration_ms: Option<u64>,
    pub dimensions: Option<(u32, u32)>,
    pub cover: Option<Cover>,
}

#[derive(Clone, Copy, Debug)]
pub struct Cover {
    pub dhash: u64,
    pub weak: bool,
}

impl Cover {
    /// Only decoded, already cached luminance. `common` marks known repeated
    /// artwork or an intro shared by distinct bodies in the local index.
    pub fn from_cache(gray: &GrayImage, common: bool) -> Option<Self> {
        if gray.width() < 9 || gray.height() < 8 {
            return None;
        }
        let small = resize(gray, 9, 8, FilterType::Triangle);
        let mut dhash = 0u64;
        let mut edges = 0;
        for row in small.as_raw().chunks_exact(9) {
            for pair in row.windows(2) {
                dhash = (dhash << 1) | u64::from(pair[0] > pair[1]);
                edges += usize::from(pair[0].abs_diff(pair[1]) >= 16);
            }
        }
        Some(Self {
            dhash,
            weak: common || edges < 12 || !(8..=56).contains(&dhash.count_ones()),
        })
    }
}

impl Decision {
    pub(super) fn compare_preview(&mut self, a: &Preview, b: &Preview) {
        if let (Some(x), Some(y)) = (a.duration_ms, b.duration_ms)
            && x > 0
            && y > 0
        {
            if x.abs_diff(y) <= (x.min(y) / 50).min(1000) {
                self.evidence.push(Evidence::Duration);
            } else {
                self.conflicts.push(Conflict::Duration);
            }
        }
        if let (Some((w, h)), Some((u, v))) = (a.dimensions, b.dimensions)
            && w.min(h).min(u).min(v) > 0
        {
            if (w, h) == (u, v) {
                self.evidence.push(Evidence::Dimensions);
            } else {
                self.conflicts.push(Conflict::Dimensions);
            }
        }
        let (Some(x), Some(y)) = (a.cover, b.cover) else {
            return;
        };
        let distance = (x.dhash ^ y.dhash).count_ones();
        self.evidence.push(Evidence::CoverDistance(distance));
        if distance > 5 {
            return;
        }
        self.relation = Relation::CoverOnly;
        if x.weak || y.weak {
            self.conflicts.push(Conflict::WeakCover);
        } else if self.evidence.contains(&Evidence::Duration)
            && self.evidence.contains(&Evidence::Dimensions)
        {
            self.relation = Relation::Similar;
        }
    }
}
