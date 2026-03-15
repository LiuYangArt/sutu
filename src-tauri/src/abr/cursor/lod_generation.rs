use super::super::types::{CursorComplexityData, GrayscaleImage};
use super::{
    build_lod_base_contours, chaikin_smooth, contour_importance_score, contour_segment_count,
    extract_raw_contours, filter_tiny_contours_for_lod, normalization_context_for_image,
    quality_gate_passed, quality_signature_for_contours, sanitize_contour_points,
    select_contours_by_importance, should_replace_with_more_similar, simplify_contour,
    sort_contours_by_area_desc, to_u32_saturating, CursorBounds, CursorLodData,
    CursorLodPathLenLimits, LodCandidate, NormalizationContext, QualitySignature,
    SimplifyAlgorithm, LOD0_CONTOUR_LIMIT, LOD1_CONTOUR_LIMIT, LOD1_SEGMENT_LIMIT,
    LOD2_CONTOUR_LIMIT, LOD2_SEGMENT_LIMIT,
};

fn build_keep_levels(max_keep: usize, min_keep: usize) -> Vec<usize> {
    let max_keep = max_keep.max(1);
    let min_keep = min_keep.max(1).min(max_keep);
    let mut levels = vec![max_keep];

    let candidates = [
        ((max_keep as f32) * 0.75).round() as usize,
        max_keep / 2,
        max_keep / 3,
        min_keep,
    ];

    for keep in candidates {
        let value = keep.clamp(min_keep, max_keep).max(1);
        if !levels.contains(&value) {
            levels.push(value);
        }
    }

    levels.sort_by(|a, b| b.cmp(a));
    levels
}

fn build_svg_path_from_contours(
    contours: &[Vec<(f32, f32)>],
    normalization: &NormalizationContext,
) -> Option<(String, CursorComplexityData)> {
    let mut svg_path = String::new();
    let mut segment_count = 0usize;
    let mut contour_count = 0usize;

    for contour in contours {
        if contour.len() < 3 {
            continue;
        }

        for (idx, (x, y)) in contour.iter().enumerate() {
            let nx = (x - normalization.center_x) / normalization.max_dim;
            let ny = (y - normalization.center_y) / normalization.max_dim;

            if idx == 0 {
                if !svg_path.is_empty() {
                    svg_path.push(' ');
                }
                svg_path.push_str(&format!("M {:.3} {:.3}", nx, ny));
            } else {
                svg_path.push_str(&format!(" L {:.3} {:.3}", nx, ny));
            }
        }
        svg_path.push_str(" Z");
        segment_count += contour_segment_count(contour);
        contour_count += 1;
    }

    if svg_path.is_empty() {
        return None;
    }

    Some((
        svg_path.clone(),
        CursorComplexityData {
            path_len: to_u32_saturating(svg_path.len()),
            segment_count: to_u32_saturating(segment_count),
            contour_count: to_u32_saturating(contour_count),
        },
    ))
}

fn build_lod_candidate(
    contours: Vec<Vec<(f32, f32)>>,
    normalization: &NormalizationContext,
) -> Option<LodCandidate> {
    let signature = quality_signature_for_contours(&contours)?;
    let (path, complexity) = build_svg_path_from_contours(&contours, normalization)?;
    Some(LodCandidate {
        path,
        complexity,
        signature,
    })
}

fn process_contours_for_lod(
    source: &[Vec<(f32, f32)>],
    epsilon: f32,
    smooth_iterations: usize,
    post_simplify_multiplier: Option<f32>,
    max_contours: usize,
    simplify_algorithm: SimplifyAlgorithm,
) -> Vec<Vec<(f32, f32)>> {
    let mut processed: Vec<Vec<(f32, f32)>> = Vec::new();
    let keep_contours = max_contours.max(1);

    for contour in source.iter().take(keep_contours) {
        let mut current = sanitize_contour_points(
            &simplify_contour(contour, epsilon, simplify_algorithm),
            0.05,
        );
        if current.len() < 3 {
            continue;
        }

        if smooth_iterations > 0 {
            current = sanitize_contour_points(&chaikin_smooth(&current, smooth_iterations), 0.05);
            if current.len() < 3 {
                continue;
            }
        }

        if let Some(multiplier) = post_simplify_multiplier {
            current = sanitize_contour_points(
                &simplify_contour(&current, epsilon * multiplier, simplify_algorithm),
                0.05,
            );
            if current.len() < 3 {
                continue;
            }
        }

        processed.push(current);
    }

    sort_contours_by_area_desc(&mut processed);
    processed
}

fn fits_lod_budget(
    complexity: &CursorComplexityData,
    path_len_limit: usize,
    segment_limit: Option<usize>,
    contour_limit: Option<usize>,
) -> bool {
    if complexity.path_len as usize > path_len_limit {
        return false;
    }
    if let Some(limit) = segment_limit {
        if complexity.segment_count as usize > limit {
            return false;
        }
    }
    if let Some(limit) = contour_limit {
        if complexity.contour_count as usize > limit {
            return false;
        }
    }
    true
}

fn build_bbox_ellipse_contour(
    contours: &[Vec<(f32, f32)>],
    segments: usize,
) -> Option<Vec<Vec<(f32, f32)>>> {
    if contours.is_empty() {
        return None;
    }

    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut has_point = false;

    for contour in contours {
        for &(x, y) in contour {
            has_point = true;
            min_x = min_x.min(x);
            min_y = min_y.min(y);
            max_x = max_x.max(x);
            max_y = max_y.max(y);
        }
    }

    if !has_point {
        return None;
    }

    let width = (max_x - min_x).max(1.0);
    let height = (max_y - min_y).max(1.0);
    let center_x = (min_x + max_x) * 0.5;
    let center_y = (min_y + max_y) * 0.5;
    let radius_x = width * 0.5;
    let radius_y = height * 0.5;
    let segment_count = segments.max(8);

    let mut ellipse = Vec::with_capacity(segment_count);
    for idx in 0..segment_count {
        let t = (idx as f32 / segment_count as f32) * std::f32::consts::TAU;
        ellipse.push((center_x + radius_x * t.cos(), center_y + radius_y * t.sin()));
    }

    Some(vec![ellipse])
}

fn downsample_contour_uniform(points: &[(f32, f32)], target_points: usize) -> Vec<(f32, f32)> {
    if points.len() <= target_points {
        return points.to_vec();
    }
    let keep = target_points.max(3);
    let n = points.len();
    let mut sampled = Vec::with_capacity(keep);

    for i in 0..keep {
        let idx = ((i as f32) * (n as f32) / (keep as f32)).floor() as usize;
        sampled.push(points[idx.min(n - 1)]);
    }

    sanitize_contour_points(&sampled, 0.05)
}

fn force_fit_contours_by_sampling(
    source: &[Vec<(f32, f32)>],
    normalization: &NormalizationContext,
    path_len_limit: usize,
    segment_limit: usize,
    contour_limit: usize,
) -> Option<LodCandidate> {
    if source.is_empty() {
        return None;
    }

    let mut selected: Vec<Vec<(f32, f32)>> = source
        .iter()
        .take(contour_limit.max(1))
        .filter(|contour| contour.len() >= 3)
        .cloned()
        .collect();
    if selected.is_empty() {
        return None;
    }

    sort_contours_by_area_desc(&mut selected);
    let keep_count = selected.len();
    let min_segments_per_contour = 6usize;
    let min_total_segments = (keep_count * min_segments_per_contour).max(24);
    let importance: Vec<f32> = selected
        .iter()
        .map(|contour| contour_importance_score(contour).max(1e-3))
        .collect();
    let total_importance: f32 = importance.iter().sum::<f32>().max(1e-3);

    for ratio in [1.0f32, 0.8, 0.65, 0.5, 0.4, 0.3, 0.22] {
        let target_total_segments = ((segment_limit as f32) * ratio).round() as usize;
        let target_total_segments = target_total_segments.max(min_total_segments);

        let mut quotas = vec![min_segments_per_contour; keep_count];
        let remaining = target_total_segments.saturating_sub(min_total_segments);
        if remaining > 0 {
            for (idx, score) in importance.iter().enumerate() {
                let extra = ((remaining as f32) * (*score / total_importance)).round() as usize;
                quotas[idx] = quotas[idx].saturating_add(extra);
            }
        }

        let mut sampled_contours = Vec::with_capacity(keep_count);
        for (contour, quota) in selected.iter().zip(quotas.iter()) {
            let sampled = downsample_contour_uniform(contour, (*quota).max(3));
            if sampled.len() >= 3 {
                sampled_contours.push(sampled);
            }
        }
        if sampled_contours.is_empty() {
            continue;
        }

        if let Some(candidate) = build_lod_candidate(sampled_contours, normalization) {
            if fits_lod_budget(
                &candidate.complexity,
                path_len_limit,
                Some(segment_limit),
                Some(contour_limit),
            ) {
                return Some(candidate);
            }
        }
    }

    None
}

fn try_generate_lod0(
    contours: &[Vec<(f32, f32)>],
    normalization: &NormalizationContext,
    reference: &QualitySignature,
    path_len_soft_limit: usize,
) -> Option<LodCandidate> {
    let source = select_contours_by_importance(contours, LOD0_CONTOUR_LIMIT, 0.001, 0.995);
    let mut best_quality_any: Option<LodCandidate> = None;
    let mut best_fallback: Option<LodCandidate> = None;

    for step in 0..8 {
        let epsilon = 0.25 + step as f32 * 0.20;
        let processed = process_contours_for_lod(
            &source,
            epsilon,
            0,
            None,
            source.len(),
            SimplifyAlgorithm::Rdp,
        );
        let Some(candidate) = build_lod_candidate(processed, normalization) else {
            continue;
        };

        if should_replace_with_more_similar(best_fallback.as_ref(), &candidate, reference, true) {
            best_fallback = Some(candidate.clone());
        }

        if !quality_gate_passed(reference, &candidate.signature) {
            continue;
        }

        if should_replace_with_more_similar(best_quality_any.as_ref(), &candidate, reference, true)
        {
            best_quality_any = Some(candidate.clone());
        }

        if fits_lod_budget(&candidate.complexity, path_len_soft_limit, None, None) {
            return Some(candidate);
        }
    }

    best_quality_any.or(best_fallback)
}

fn try_generate_lod1(
    contours: &[Vec<(f32, f32)>],
    normalization: &NormalizationContext,
    reference: &QualitySignature,
    path_len_limit: usize,
) -> Option<LodCandidate> {
    let denoised = filter_tiny_contours_for_lod(contours, 0.00005, 0.002);
    let source = select_contours_by_importance(&denoised, LOD1_CONTOUR_LIMIT, 0.0001, 0.9995);
    let max_contours = source.len().max(1);
    let min_keep = if max_contours >= 48 {
        12
    } else if max_contours >= 24 {
        8
    } else if max_contours >= 10 {
        4
    } else {
        1
    };
    let keep_levels = build_keep_levels(max_contours, min_keep);
    let epsilons = [0.18f32, 0.28, 0.40, 0.60, 0.90, 1.30, 1.90];
    let mut best_quality_budget_candidate: Option<LodCandidate> = None;
    let mut budget_only_candidate: Option<LodCandidate> = None;
    let target_path_utilization = ((path_len_limit as f32) * 0.70) as usize;
    let target_segment_utilization = ((LOD1_SEGMENT_LIMIT as f32) * 0.85) as usize;

    for &keep in &keep_levels {
        for &epsilon in &epsilons {
            let processed =
                process_contours_for_lod(&source, epsilon, 0, None, keep, SimplifyAlgorithm::Rdp);
            let Some(candidate) = build_lod_candidate(processed, normalization) else {
                continue;
            };
            if (candidate.complexity.contour_count as usize) < min_keep {
                continue;
            }

            if !fits_lod_budget(
                &candidate.complexity,
                path_len_limit,
                Some(LOD1_SEGMENT_LIMIT),
                Some(LOD1_CONTOUR_LIMIT),
            ) {
                continue;
            }

            if quality_gate_passed(reference, &candidate.signature) {
                let path_len = candidate.complexity.path_len as usize;
                let segment_count = candidate.complexity.segment_count as usize;
                if path_len >= target_path_utilization
                    || segment_count >= target_segment_utilization
                {
                    return Some(candidate);
                }
                if should_replace_with_more_similar(
                    best_quality_budget_candidate.as_ref(),
                    &candidate,
                    reference,
                    true,
                ) {
                    best_quality_budget_candidate = Some(candidate.clone());
                }
            }

            if should_replace_with_more_similar(
                budget_only_candidate.as_ref(),
                &candidate,
                reference,
                true,
            ) {
                budget_only_candidate = Some(candidate);
            }
        }
    }

    if let Some(candidate) = best_quality_budget_candidate {
        return Some(candidate);
    }

    if let Some(candidate) = budget_only_candidate {
        return Some(candidate);
    }

    for segments in [96usize, 72, 56, 40, 32, 24, 16] {
        let Some(fallback_contours) = build_bbox_ellipse_contour(&source, segments) else {
            continue;
        };
        let Some(candidate) = build_lod_candidate(fallback_contours, normalization) else {
            continue;
        };
        if fits_lod_budget(
            &candidate.complexity,
            path_len_limit,
            Some(LOD1_SEGMENT_LIMIT),
            Some(LOD1_CONTOUR_LIMIT),
        ) {
            return Some(candidate);
        }
    }

    None
}

fn try_generate_lod2(
    contours: &[Vec<(f32, f32)>],
    normalization: &NormalizationContext,
    reference: &QualitySignature,
    path_len_limit: usize,
) -> Option<LodCandidate> {
    let denoised = filter_tiny_contours_for_lod(contours, 0.0015, 0.02);
    let source = select_contours_by_importance(&denoised, LOD2_CONTOUR_LIMIT, 0.06, 0.90);
    if source.is_empty() {
        return None;
    }

    let mut best_budget_candidate: Option<LodCandidate> = None;
    let max_contours = source.len().clamp(1, LOD2_CONTOUR_LIMIT);
    let keep_levels = [max_contours, max_contours.div_ceil(2), 1];
    let candidates: &[(f32, Option<f32>, SimplifyAlgorithm)] = &[
        (2.10, Some(1.20), SimplifyAlgorithm::Rdp),
        (3.20, Some(1.30), SimplifyAlgorithm::Rdp),
        (4.60, Some(1.35), SimplifyAlgorithm::Rdp),
    ];

    for &keep in &keep_levels {
        for &(epsilon, post_mul, algorithm) in candidates {
            let processed =
                process_contours_for_lod(&source, epsilon, 0, post_mul, keep, algorithm);
            let Some(candidate) = build_lod_candidate(processed, normalization) else {
                continue;
            };
            if !fits_lod_budget(
                &candidate.complexity,
                path_len_limit,
                Some(LOD2_SEGMENT_LIMIT),
                Some(LOD2_CONTOUR_LIMIT),
            ) {
                continue;
            }

            if quality_gate_passed(reference, &candidate.signature) {
                return Some(candidate);
            }

            if should_replace_with_more_similar(
                best_budget_candidate.as_ref(),
                &candidate,
                reference,
                true,
            ) {
                best_budget_candidate = Some(candidate);
            }
        }
    }

    if let Some(candidate) = best_budget_candidate {
        return Some(candidate);
    }

    if let Some(candidate) = force_fit_contours_by_sampling(
        &source,
        normalization,
        path_len_limit,
        LOD2_SEGMENT_LIMIT,
        LOD2_CONTOUR_LIMIT,
    ) {
        return Some(candidate);
    }

    for segments in [64usize, 48, 32, 24, 16, 12, 8] {
        let Some(fallback_contours) = build_bbox_ellipse_contour(&source, segments) else {
            continue;
        };
        let Some(candidate) = build_lod_candidate(fallback_contours, normalization) else {
            continue;
        };
        if fits_lod_budget(
            &candidate.complexity,
            path_len_limit,
            Some(LOD2_SEGMENT_LIMIT),
            Some(LOD2_CONTOUR_LIMIT),
        ) {
            return Some(candidate);
        }
    }

    None
}

pub fn generate_cursor_lods(img: &GrayscaleImage, limits: CursorLodPathLenLimits) -> CursorLodData {
    if img.width < 2 || img.height < 2 || img.data.is_empty() {
        return CursorLodData::empty();
    }

    let raw_contours = extract_raw_contours(img, 128);
    if raw_contours.is_empty() {
        return CursorLodData::empty();
    }
    let lod_base_contours = build_lod_base_contours(&raw_contours);
    if lod_base_contours.is_empty() {
        return CursorLodData::empty();
    }

    let normalization = normalization_context_for_image(img);
    let Some(reference_signature) = quality_signature_for_contours(&lod_base_contours) else {
        return CursorLodData::empty();
    };

    let lod0 = try_generate_lod0(
        &lod_base_contours,
        &normalization,
        &reference_signature,
        limits.lod0_path_len_soft_limit,
    );
    let lod1 = lod0
        .as_ref()
        .and_then(|candidate| {
            fits_lod_budget(
                &candidate.complexity,
                limits.lod1_path_len_limit,
                Some(LOD1_SEGMENT_LIMIT),
                Some(LOD1_CONTOUR_LIMIT),
            )
            .then(|| candidate.clone())
        })
        .or_else(|| {
            try_generate_lod1(
                &lod_base_contours,
                &normalization,
                &reference_signature,
                limits.lod1_path_len_limit,
            )
        });

    let lod2_from_existing = lod1.as_ref().or(lod0.as_ref()).and_then(|candidate| {
        fits_lod_budget(
            &candidate.complexity,
            limits.lod2_path_len_limit,
            Some(LOD2_SEGMENT_LIMIT),
            Some(LOD2_CONTOUR_LIMIT),
        )
        .then(|| candidate.clone())
    });

    let lod2 = lod2_from_existing.or_else(|| {
        try_generate_lod2(
            &lod_base_contours,
            &normalization,
            &reference_signature,
            limits.lod2_path_len_limit,
        )
    });

    CursorLodData {
        path_lod0: lod0.as_ref().map(|item| item.path.clone()),
        path_lod1: lod1.as_ref().map(|item| item.path.clone()),
        path_lod2: lod2.as_ref().map(|item| item.path.clone()),
        complexity_lod0: lod0.map(|item| item.complexity),
        complexity_lod1: lod1.map(|item| item.complexity),
        complexity_lod2: lod2.map(|item| item.complexity),
        bounds: Some(CursorBounds {
            width: img.width as f32,
            height: img.height as f32,
        }),
    }
}
