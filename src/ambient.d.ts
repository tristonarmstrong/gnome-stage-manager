import '@girs/gnome-shell/ambient';
import '@girs/gnome-shell/extensions/global';
import type Clutter from 'gi://Clutter';

/**
 * GNOME Shell's `environment.js` normalizes `_easeActor` keys with `p.replaceAll('_', '-')`
 * to look up and cancel Clutter transitions, so snake_case keys are required at runtime
 * for reliable `onComplete` callbacks and transition cancellation.
 */
interface SnakeCaseEaseParams {
    duration?: number;
    delay?: number;
    mode?: Clutter.AnimationMode;
    repeatCount?: number;
    autoReverse?: boolean;
    animationRequired?: boolean;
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

declare module '@girs/clutter-51/clutter-51' {
    export namespace Clutter {
        interface Actor {
            ease(props: SnakeCaseEaseParams): void;
        }
    }
}
