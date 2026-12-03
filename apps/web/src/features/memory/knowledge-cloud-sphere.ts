import * as THREE from "three";
import type { CloudMotion } from "./knowledge-cloud-neural";

/**
 * Clean constellation dots with smooth photographic optical bokeh.
 * Unselected nodes render as tactile warm-gray solid dots (with a subtle foreground glint)
 * that soften into circular bokeh disks out of focus; selected and hovered nodes glow
 * in postal orange with zero yarn-ball wireframe shells.
 */
export function cloudSphereMaterial(motion: CloudMotion, phase: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      time: motion.time,
      viewRotation: motion.viewRotation,
      phase: { value: phase },
      radius: { value: 1 },
      blur: { value: 0 },
      extent: { value: 2 },
      color: { value: new THREE.Color() },
      accent: { value: new THREE.Color() },
      emphasis: { value: 0 },
      visibility: { value: 1 },
      dark: motion.dark,
    },
    vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `
      uniform float time, phase, radius, blur, extent, emphasis, visibility, dark;
      uniform mat3 viewRotation;
      uniform vec3 color, accent;
      varying vec2 vUv;

      void main() {
        vec2 pixel = (vUv * 2. - 1.) * extent;
        float dist = length(pixel);

        float radialWindow = 1. - smoothstep(extent * 0.55, extent * 0.96, dist);
        if (radialWindow <= 0.002) discard;

        float selected = step(0.9, emphasis);
        float hovered = smoothstep(0.25, 0.55, emphasis) * (1. - selected);
        float isLit = max(selected, hovered * 0.75);

        float bokeh = smoothstep(0.6, 4.5, blur);
        float effectiveR = radius + blur * 0.52;

        // Sharp circle at rest/in-focus -> smooth circular bokeh disk when defocused
        float sharpDot = 1. - smoothstep(max(0., effectiveR - 0.85), effectiveR + 0.7, dist);
        float bokehDisk = 1. - smoothstep(effectiveR * 0.28, effectiveR, dist);
        float body = mix(sharpDot, bokehDisk, bokeh);

        // Subtle foreground top-left highlight glint matching prototype tactile dot read
        vec2 specPos = vec2(-0.25, 0.25) * effectiveR;
        float specMask = smoothstep(3.2, 5.2, radius) * (1. - bokeh) * (1. - isLit);
        float spec = exp(-dot(pixel - specPos, pixel - specPos) / max(0.3, effectiveR * effectiveR * 0.08)) * specMask * 0.24;

        // Warm postal-orange radial glow for selected / hovered nodes
        float haloSigma = max(1.2, effectiveR * mix(1.45, 1.75, selected));
        float halo = exp(-dist * dist / (haloSigma * haloSigma)) * mix(0.48, 0.74, selected) * isLit * (1. - bokeh * 0.35);

        float energy = 1. / (1. + blur * 0.14);
        float bodyAlpha = body * mix(mix(0.94, 0.52, bokeh), 0.98, isLit);
        float alpha = (bodyAlpha * energy + halo * radialWindow) * visibility;
        if (alpha < 0.003) discard;

        vec3 hoverInk = mix(accent, vec3(1., 1., 1.), 0.34);
        vec3 baseInk = mix(color, mix(hoverInk, accent, selected), isLit);
        vec3 ink = mix(baseInk, vec3(1., 1., 1.), spec * 0.55);
        ink = mix(ink, accent, clamp(halo * (1. - body * 0.6), 0., 0.85) * isLit);

        gl_FragColor = vec4(ink, min(alpha, 0.96));
        #include <colorspace_fragment>
      }
    `,
  });
}
