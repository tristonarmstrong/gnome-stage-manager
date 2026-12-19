// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

export interface SpringCurve {
    readonly duration: number;
    readonly c1x: number;
    readonly c1y: number;
    readonly c2x: number;
    readonly c2y: number;
}

/**
 * Tuned cubic-bezier spring presets modeled on spatial/effects spring physics:
 * - Spatial springs use subtle, mass-scaled overshoot (2%–6%) so motion feels
 *   expressive and friendly without feeling cartoonish or wobbly.
 * - Opacity and color transitions are always separated onto critically damped
 *   non-overshooting curves so they never clip or flash.
 */
export const MOTION = {
    /** Fast, playful tactile pop (~6% overshoot): hover lift, + merge button pop, drag restore. */
    POP: {
        duration: 260,
        c1x: 0.18,
        c1y: 1.44,
        c2x: 0.32,
        c2y: 1.0,
    },
    /** Balanced expressive spatial spring (~4% overshoot): strip reveal, card entrance, parting/reorder, snap-back. */
    SPRING: {
        duration: 310,
        c1x: 0.18,
        c1y: 1.35,
        c2x: 0.32,
        c2y: 1.0,
    },
    /** Weighty, confident window spring (~1.9% overshoot): stage entrance, partial-drop expand, drag spring-back. */
    WINDOW: {
        duration: 350,
        c1x: 0.20,
        c1y: 1.24,
        c2x: 0.34,
        c2y: 1.0,
    },
    /** Soft cushioned settle (~0.8% overshoot): calm return to resting hover state. */
    SETTLE: {
        duration: 240,
        c1x: 0.22,
        c1y: 1.15,
        c2x: 0.36,
        c2y: 1.0,
    },
    /** Decisive, clean non-overshooting exit (0% overshoot): strip auto-hide / tuck away. */
    RETRACT: {
        duration: 200,
        c1x: 0.28,
        c1y: 0.0,
        c2x: 0.22,
        c2y: 1.0,
    },
} as const satisfies Record<string, SpringCurve>;

const SPATIAL_KEYS = [
    'x',
    'y',
    'width',
    'height',
    'scale_x',
    'scale_y',
    'translation_x',
    'translation_y',
    'translation_z',
    'rotation_angle_x',
    'rotation_angle_y',
    'rotation_angle_z',
] as const;

type SpatialKey = (typeof SPATIAL_KEYS)[number];

export interface SpringEaseOptions {
    duration?: number;
    delay?: number;
    opacityDuration?: number;
    onComplete?: () => void;
    onStopped?: (isFinished: boolean) => void;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    opacity?: number;
    scale_x?: number;
    scale_y?: number;
    translation_x?: number;
    translation_y?: number;
    translation_z?: number;
    rotation_angle_x?: number;
    rotation_angle_y?: number;
    rotation_angle_z?: number;
}

export function isReducedMotion(): boolean {
    try {
        const settings = St.Settings.get();
        return !settings.enable_animations ||
            settings.reducedMotion === St.ReducedMotion.REDUCE;
    } catch {
        return false;
    }
}

/**
 * Eases an actor using a native Clutter cubic-bezier spring curve for spatial
 * properties while automatically routing opacity onto a smooth, non-overshooting
 * effects curve. Respects GNOME's Reduced Motion accessibility setting.
 */
export function easeSpring(
    actor: Clutter.Actor,
    curve: SpringCurve,
    options: SpringEaseOptions
): void {
    const reduced = isReducedMotion();
    const baseDuration = options.duration ?? curve.duration;
    const duration = reduced ? Math.min(baseDuration, 130) : baseDuration;
    const delay = reduced ? 0 : (options.delay ?? 0);

    const spatialProps: Record<string, number> = {};
    const spatialKeys: SpatialKey[] = [];

    for (const key of SPATIAL_KEYS) {
        const value = options[key];
        if (value !== undefined) {
            spatialProps[key] = value;
            spatialKeys.push(key);
        }
    }

    const hasSpatial = spatialKeys.length > 0;
    const hasOpacity = options.opacity !== undefined;

    if (hasSpatial) {
        actor.ease({
            ...spatialProps,
            duration,
            ...(delay > 0 ? {delay} : {}),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            ...(options.onComplete ? {onComplete: options.onComplete} : {}),
            ...(options.onStopped ? {onStopped: options.onStopped} : {}),
        });

        if (!reduced) {
            const c1 = new Graphene.Point({x: curve.c1x, y: curve.c1y});
            const c2 = new Graphene.Point({x: curve.c2x, y: curve.c2y});

            for (const key of spatialKeys) {
                const transition = actor.get_transition(key.replaceAll('_', '-'));
                if (transition)
                    transition.set_cubic_bezier_progress(c1, c2);
            }
        }
    }

    if (hasOpacity && options.opacity !== undefined) {
        const opacityDuration = options.opacityDuration ??
            (reduced ? Math.min(duration, 120) : Math.max(100, Math.round(duration * 0.55)));

        actor.ease({
            opacity: options.opacity,
            duration: opacityDuration,
            ...(delay > 0 ? {delay} : {}),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            ...(!hasSpatial && options.onComplete ? {onComplete: options.onComplete} : {}),
            ...(!hasSpatial && options.onStopped ? {onStopped: options.onStopped} : {}),
        });
    }
}

/**
 * Eases non-spatial effects (opacity, subtle micro-presses) with a smooth,
 * critically damped curve (zero overshoot).
 */
export function easeEffect(
    actor: Clutter.Actor,
    options: Omit<SpringEaseOptions, 'opacityDuration'> & {mode?: Clutter.AnimationMode}
): void {
    const reduced = isReducedMotion();
    const baseDuration = options.duration ?? 140;
    const duration = reduced ? Math.min(baseDuration, 100) : baseDuration;
    const {delay, mode, ...rest} = options;

    actor.ease({
        ...rest,
        duration,
        ...(!reduced && delay && delay > 0 ? {delay} : {}),
        mode: mode ?? Clutter.AnimationMode.EASE_OUT_QUAD,
    });
}
