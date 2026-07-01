import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Cloud Flythrough — raymarched volumetric clouds.

   For each fragment we step a ray forward through a 3-D density field
   (FBM evaluated in 3-space). Each step contributes density * step to
   the alpha buildup, and the colour blends from a directional sun
   contribution (light scattered toward the camera) plus cloud-shadow
   gradients. The 3-D field scrolls along z over time so the camera
   appears to fly forward.

   For performance we cap at 24 steps and use a coarse FBM. That's
   plenty for a hero — quality comes from the colour mix, not from
   the step count.
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

uniform vec2  u_resolution;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;

uniform vec3  u_skyTop;
uniform vec3  u_skyBot;
uniform vec3  u_cloud;
uniform vec3  u_shadow;
uniform vec3  u_sun;
uniform float u_density;
uniform float u_speed;
uniform float u_sunStrength;

float h31(vec3 p) {
	p = fract(p * 0.1031);
	p += dot(p, p.yzx + 33.33);
	return fract((p.x + p.y) * p.z);
}
float vNoise3(vec3 p) {
	vec3 i = floor(p), f = fract(p);
	vec3 u = f * f * (3.0 - 2.0 * f);
	float n000 = h31(i + vec3(0,0,0));
	float n100 = h31(i + vec3(1,0,0));
	float n010 = h31(i + vec3(0,1,0));
	float n110 = h31(i + vec3(1,1,0));
	float n001 = h31(i + vec3(0,0,1));
	float n101 = h31(i + vec3(1,0,1));
	float n011 = h31(i + vec3(0,1,1));
	float n111 = h31(i + vec3(1,1,1));
	float nx00 = mix(n000, n100, u.x);
	float nx10 = mix(n010, n110, u.x);
	float nx01 = mix(n001, n101, u.x);
	float nx11 = mix(n011, n111, u.x);
	float nxy0 = mix(nx00, nx10, u.y);
	float nxy1 = mix(nx01, nx11, u.y);
	return mix(nxy0, nxy1, u.z);
}
float fbm3(vec3 p) {
	// 3 octaves — enough fluffiness for hero scale without the cost
	// of a 4-octave loop on every density sample.
	float v = 0.0, a = 0.60;
	for (int i = 0; i < 3; i++) {
		v += a * vNoise3(p);
		p = p * 2.05 + vec3(11.0, -7.0, 5.0);
		a *= 0.5;
	}
	return v;
}
// Coarse density used by the shadow sample — 2 octaves is plenty for
// occlusion (we only need a "is there cloud here?" answer, not detail).
float fbm3Lo(vec3 p) {
	float v = 0.55 * vNoise3(p);
	v += 0.275 * vNoise3(p * 2.05 + vec3(11.0, -7.0, 5.0));
	return v;
}
float cloudDensityLo(vec3 p) {
	float vEnv = exp(-pow((p.y - 0.40) * 1.6, 2.0));
	if (vEnv < 0.01) return 0.0;
	vec3 q = p * vec3(0.85, 1.10, 0.55);
	float n = fbm3Lo(q);
	return clamp((n - 0.50) * 2.6, 0.0, 1.0) * vEnv;
}

// Cloud density — clouds live in a thin horizontal slab; we ALSO
// modulate the threshold along z so dense cloud banks alternate with
// clear stretches as the camera flies forward. Without this modulation
// the camera spends most of the flight inside continuous cloud cover
// with no sky visible.
float cloudDensity(vec3 p) {
	// Tight vertical envelope so the cloud layer reads as a deck.
	float vEnv = exp(-pow((p.y - 0.40) * 2.0, 2.0));
	if (vEnv < 0.01) return 0.0;
	// Stretched FBM — z scaled smaller so clouds extend in flight dir.
	vec3 q = p * vec3(0.85, 1.10, 0.55);
	float n = fbm3(q);
	n += 0.15 * vNoise3(p * 2.20);
	// Z-modulated threshold: cycles between 0.30 (dense banks) and
	// 0.85 (mostly clear sky) along the flight path. Two octaves of
	// modulation so dense/clear stretches aren't periodic.
	float zMod = 0.58 + 0.27 * sin(p.z * 0.65) + 0.10 * sin(p.z * 1.40 + 1.7);
	float d = clamp((n - zMod) * 2.6, 0.0, 1.0);
	return d * vEnv;
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);

	// Sky gradient.
	float skyT = clamp(0.5 - fragUV.y, 0.0, 1.0);
	vec3 sky = mix(u_skyBot, u_skyTop, smoothstep(0.0, 1.0, skyT));

	// Camera flying along +z just ABOVE the cloud deck (peak y=0.40)
	// with a slight downward pitch — clouds fill the lower portion of
	// the frame, sky stays clear above the horizon. Periodically the
	// camera dips into a cloud bank thanks to the z-modulated density.
	vec2 ptr = (u_inputActive > 0.5) ? (u_input - 0.5) * 0.30 : vec2(0.0);
	vec3 ro = vec3(0.0, 0.55, u_time * u_speed * 0.8);
	vec3 rd = normalize(vec3(fragUV.x + ptr.x, fragUV.y + ptr.y - 0.08, 1.0));
	vec3 sunDir = normalize(vec3(0.45, 0.55, 0.70));

	// Raymarch forward — alpha-front-to-back accumulation with Beer's-
	// law extinction toward the sun for self-shadowing. Adaptive step:
	// outside the cloud layer or in empty space we take longer steps
	// to skip past wasted samples; inside cloud we step normally.
	float t = 0.05;
	float alpha = 0.0;
	vec3 colAcc = vec3(0.0);
	const int STEPS = 36;
	const float STEP_SIZE = 0.10;
	// Sun-side terms hoisted out of the loop — they don't depend on p.
	float fs = pow(max(0.0, dot(rd, sunDir)), 6.0);
	vec3 fsCol = u_sun * fs * 0.55 * u_sunStrength;
	vec3 silverCol = u_sun * fs * 0.40 * u_sunStrength;
	for (int i = 0; i < STEPS; i++) {
		vec3 p = ro + rd * t;
		// Skip past the cloud layer band entirely with a longer step.
		if (p.y < -0.6 || p.y > 1.4) {
			t += STEP_SIZE * 2.5;
			continue;
		}
		float d = cloudDensity(p) * u_density;
		if (d > 0.005) {
			// Self-shadow: sample LOW-octave density a short way toward
			// the sun and use Beer's law to attenuate light reaching
			// this point. Lo octaves are fine for occlusion.
			float ld = cloudDensityLo(p + sunDir * 0.30) * u_density;
			float light = exp(-ld * 2.5);
			vec3 cloudCol = mix(u_shadow, u_cloud, light);
			cloudCol += fsCol;
			cloudCol += silverCol * light;
			float a = clamp(d * STEP_SIZE * 4.5, 0.0, 1.0);
			colAcc += cloudCol * a * (1.0 - alpha);
			alpha += a * (1.0 - alpha);
			if (alpha > 0.98) break;
			t += STEP_SIZE;
		} else {
			// Empty fragment — extend the step so we cover ground faster.
			t += STEP_SIZE * 1.8;
		}
	}

	vec3 col = mix(sky, colAcc / max(alpha, 0.001), alpha);

	// Sun disc in the sky behind the clouds.
	float sunAng = max(0.0, dot(rd, sunDir));
	float sunDisc = pow(sunAng, 80.0);
	float sunHalo = pow(sunAng, 12.0);
	col += u_sun * sunDisc * 1.4 * (1.0 - alpha);
	col += u_sun * sunHalo * 0.18 * (1.0 - alpha * 0.6) * u_sunStrength;

	// Vignette + grain.
	float vr = length(fragUV);
	col *= 1.0 - smoothstep(0.65, 1.45, vr) * 0.35;
	uvec2 g = uvec2(gl_FragCoord.xy) ^ uvec2(uint(u_time * 71.41));
	g = g * 1664525u + 1013904223u;
	g.x += g.y * 1664525u; g.y += g.x * 1664525u; g ^= (g >> 16u);
	col += (float(g.x & 0xFFu) / 255.0 - 0.5) * 0.012;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(f, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, t, s) {
    const sh = gl.createShader(t);
    gl.shaderSource(sh, s);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.error('[cloud-flythrough]', gl.getShaderInfoLog(sh));
        throw new Error('compile');
    }
    return sh;
}
function CloudFlythroughHero(props) {
    const { size, input, reducedMotion, skyTop = '#3a78c8', skyBottom = '#cfe6f4', cloudColor = '#ffffff', shadowColor = '#5e7798', sunColor = '#fff5d0', density = 1, speed = 0.6, sunStrength = 1, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    React.useEffect(() => {
        const c = canvasRef.current;
        if (!c)
            return;
        const gl = c.getContext('webgl2', { antialias: false, alpha: false });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const p = gl.createProgram();
            gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(p);
            if (!gl.getProgramParameter(p, gl.LINK_STATUS))
                throw new Error('link');
            programRef.current = p;
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(p, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const n of ['u_resolution', 'u_time', 'u_input', 'u_inputActive', 'u_skyTop', 'u_skyBot', 'u_cloud', 'u_shadow', 'u_sun', 'u_density', 'u_speed', 'u_sunStrength']) {
                uRef.current[n] = gl.getUniformLocation(p, n);
            }
            gl.useProgram(p);
        }
        catch { }
    }, []);
    React.useEffect(() => {
        const c = canvasRef.current, gl = glRef.current;
        if (!c || !gl)
            return;
        // Render at ~75 % of the device pixel ratio. Volumetric raymarch
        // is pixel-bound; at the cloud's frequency a small DPR reduction
        // is invisible but ~halves shader cost on a 2× display.
        const dpr = Math.min(size.dpr, 2) * 0.75;
        const w = Math.max(1, Math.floor(size.width * dpr)), h = Math.max(1, Math.floor(size.height * dpr));
        if (c.width !== w)
            c.width = w;
        if (c.height !== h)
            c.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    const eff = reducedMotion ? 0 : speed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current, p = programRef.current, c = canvasRef.current;
        if (!gl || !p || !c)
            return;
        gl.useProgram(p);
        const u = uRef.current;
        const [tR, tG, tB] = parseHex(skyTop);
        const [bR, bG, bB] = parseHex(skyBottom);
        const [cR, cG, cB] = parseHex(cloudColor);
        const [shR, shG, shB] = parseHex(shadowColor);
        const [snR, snG, snB] = parseHex(sunColor);
        gl.uniform2f(u.u_resolution, c.width, c.height);
        gl.uniform1f(u.u_time, elapsed);
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform3f(u.u_skyTop, tR, tG, tB);
        gl.uniform3f(u.u_skyBot, bR, bG, bB);
        gl.uniform3f(u.u_cloud, cR, cG, cB);
        gl.uniform3f(u.u_shadow, shR, shG, shB);
        gl.uniform3f(u.u_sun, snR, snG, snB);
        gl.uniform1f(u.u_density, density);
        gl.uniform1f(u.u_speed, eff);
        gl.uniform1f(u.u_sunStrength, sunStrength);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: skyBottom }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-cloud-flythrough-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
export default function CloudFlythrough(props) {
    return _jsx(CrazyGLWrapper, { hero: CloudFlythroughHero, metadata: metadata, ...props });
}
export { metadata };
