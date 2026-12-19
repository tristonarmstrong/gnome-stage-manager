// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';

const FRAGMENT_DECLARATIONS = `
uniform sampler2D tex;
uniform vec2 u_size;
uniform float u_radius;
uniform float u_border_width;
uniform float u_border_alpha;
`;

const FRAGMENT_CODE = `
vec4 color = cogl_color_in * texture2D(tex, cogl_tex_coord_in[0].xy);
vec2 p = cogl_tex_coord_in[0].xy * u_size - 0.5 * u_size;
vec2 half_size = max(0.5 * u_size - vec2(u_radius), vec2(0.0));
vec2 q = abs(p) - half_size;
float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_radius;
float outer_alpha = 1.0 - smoothstep(-0.75, 0.75, dist);
vec4 clipped = color * outer_alpha;
float border_mask = u_border_width > 0.0
    ? smoothstep(-u_border_width - 0.75, -u_border_width + 0.75, dist)
    : 0.0;
float border_a = u_border_alpha * border_mask * outer_alpha;
cogl_color_out = vec4(border_a) + clipped * (1.0 - border_a);
`;

/**
 * GPU-accelerated anti-aliased rounded-corner clipping effect with an optional
 * SDF-matched crisp inner rim border so window corners and card borders align
 * pixel-perfectly at every scale factor and 3D tilt angle.
 */
export class RoundedClipEffect extends Clutter.ShaderEffect {
    static {
        GObject.registerClass(this);
    }

    private _radius: number;
    private _borderWidth: number;
    private _borderAlpha: number;

    constructor(radius = 10, borderWidth = 0, borderAlpha = 0.24) {
        super();
        this._radius = Math.max(0, radius);
        this._borderWidth = Math.max(0, borderWidth);
        this._borderAlpha = Math.min(1, Math.max(0, borderAlpha));
    }

    get radius(): number {
        return this._radius;
    }

    set radius(value: number) {
        const next = Math.max(0, value);
        if (this._radius === next)
            return;
        this._radius = next;
        this.queue_repaint();
    }

    get borderWidth(): number {
        return this._borderWidth;
    }

    set borderWidth(value: number) {
        const next = Math.max(0, value);
        if (this._borderWidth === next)
            return;
        this._borderWidth = next;
        this.queue_repaint();
    }

    get borderAlpha(): number {
        return this._borderAlpha;
    }

    set borderAlpha(value: number) {
        const next = Math.min(1, Math.max(0, value));
        if (this._borderAlpha === next)
            return;
        this._borderAlpha = next;
        this.queue_repaint();
    }

    override vfunc_get_static_snippet(): Cogl.Snippet {
        const snippet = Cogl.Snippet.new(
            Cogl.SnippetHook.FRAGMENT,
            FRAGMENT_DECLARATIONS,
            null
        );
        snippet.set_replace(FRAGMENT_CODE);
        return snippet;
    }

    override vfunc_paint_target(
        node: Clutter.PaintNode,
        paintContext: Clutter.PaintContext
    ): void {
        const actor = this.get_actor();
        if (actor) {
            const width = Math.max(1, actor.width);
            const height = Math.max(1, actor.height);
            const clampedRadius = Math.min(this._radius, width * 0.5, height * 0.5);

            this.set_uniform_float('u_size', 2, [width, height]);
            this.set_uniform_float('u_radius', 1, [clampedRadius]);
            this.set_uniform_float('u_border_width', 1, [this._borderWidth]);
            this.set_uniform_float('u_border_alpha', 1, [this._borderAlpha]);
        }

        super.vfunc_paint_target(node, paintContext);
    }
}
