import * as THREE from "three";

export const NEURON_RADIUS = 0.3;
export interface CloudMotion {
  time: THREE.IUniform<number>;
  projectionScale: THREE.IUniform<number>;
  focusDepth: THREE.IUniform<number>;
  blurScale: THREE.IUniform<number>;
  viewRotation: THREE.IUniform<THREE.Matrix3>;
  dark: THREE.IUniform<number>;
}

/** Stable organic bends, anchored exactly to the two semantically related nodes. */
export function neuralFilamentPoints(from: THREE.Vector3, to: THREE.Vector3, identity: string, strand = 0): THREE.Vector3[] {
  const direction = to.clone().sub(from), length = direction.length();
  const axis = direction.clone().normalize();
  const side = new THREE.Vector3().crossVectors(axis, Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(axis, side);
  const phase = [...identity].reduce((sum, letter, i) => sum + letter.charCodeAt(0) * (i + 1), 0);
  const fiberPhase = phase + strand * 2.399, spread = strand ? Math.min(NEURON_RADIUS * 0.17, length * 0.006) : 0;
  const attachment = strand ? 0.065 : 0;
  const start = axis.clone().multiplyScalar(0.75).addScaledVector(side, Math.cos(phase) * 0.5 + Math.cos(fiberPhase) * attachment).addScaledVector(up, Math.sin(phase) * 0.43 + Math.sin(fiberPhase) * attachment).normalize().multiplyScalar(NEURON_RADIUS).add(from);
  const end = axis.clone().multiplyScalar(-0.75).addScaledVector(side, Math.sin(phase * 1.3) * 0.5 + Math.sin(fiberPhase) * attachment).addScaledVector(up, Math.cos(phase * 1.3) * 0.43 + Math.cos(fiberPhase) * attachment).normalize().multiplyScalar(NEURON_RADIUS).add(to);
  const control: THREE.Vector3[] = [];
  for (let i = 0; i <= 7; i++) {
    // One common curve; fine fibers wander locally within the same narrow bundle.
    const t = i / 7, envelope = Math.sin(Math.PI * t), bend = length * 0.06 * envelope;
    control.push(start.clone().lerp(end, t)
      .addScaledVector(side, bend * Math.sin(t * 5.1 + phase))
      .addScaledVector(up, bend * 0.7 * Math.sin(t * 7.7 + phase * 0.37))
      .addScaledVector(side, spread * envelope * Math.sin(t * 8.0 + fiberPhase))
      .addScaledVector(up, spread * envelope * Math.cos(t * 6.0 + fiberPhase)));
  }
  control[0] = start; control[7] = end;
  return new THREE.CatmullRomCurve3(control).getPoints(64);
}

/** Camera-facing ribbon with sufficient area for a lens-defocused fiber. */
export function neuralFilamentGeometry(points: THREE.Vector3[]): THREE.BufferGeometry {
  const positions: number[] = [], tangents: number[] = [], sides: number[] = [], progress: number[] = [], indices: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const tangent = points[Math.min(i + 1, points.length - 1)]!.clone().sub(points[Math.max(0, i - 1)]!).normalize();
    for (const side of [-1, 1]) {
      positions.push(...points[i]!.toArray()); tangents.push(...tangent.toArray()); sides.push(side); progress.push(i / (points.length - 1));
    }
    if (i) { const n = i * 2; indices.push(n - 2, n - 1, n, n - 1, n + 1, n); }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("tangent", new THREE.Float32BufferAttribute(tangents, 3));
  geometry.setAttribute("side", new THREE.Float32BufferAttribute(sides, 1));
  geometry.setAttribute("progress", new THREE.Float32BufferAttribute(progress, 1));
  geometry.setIndex(indices);
  return geometry;
}

export function neuralFilamentMaterial(motion: CloudMotion, phase: number, strand = 0): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { time: motion.time, projectionScale: motion.projectionScale, emphasis: { value: 0 }, visibility: { value: 1 }, phase: { value: phase },
      thickness: { value: strand ? 0.48 : 0.8 }, fiberPhase: { value: phase + strand * 2.399 }, secondary: { value: strand ? 1 : 0 }, sourceColor: { value: new THREE.Color() }, targetColor: { value: new THREE.Color() }, accent: { value: new THREE.Color() },
      sourceOffset: { value: new THREE.Vector3() }, targetOffset: { value: new THREE.Vector3() }, focusDepth: motion.focusDepth, blurScale: motion.blurScale },
    vertexShader: `
      uniform float projectionScale;
      uniform float time, phase, thickness, fiberPhase, secondary;
      uniform float focusDepth, blurScale;
      uniform vec3 sourceOffset, targetOffset;
      attribute vec3 tangent;
      attribute float side;
      attribute float progress;
      varying float vSide;
      varying float vProgress;
      varying float vBlur, vWidth, vBaseWidth;
      void main() {
        vec3 drift = mix(sourceOffset, targetOffset, progress);
        float envelope = sin(progress * 3.14159);
        drift.y += envelope * (sin(time * 0.9 + phase + progress * 5.0) - sin(phase + progress * 5.0)) * 0.035;
        drift.z += envelope * sin(time * 0.7 + phase * 1.7 + progress * 3.0) * 0.025;
        drift.yz += envelope * secondary * 0.008 * vec2(sin(time * 0.8 + fiberPhase + progress * 7.0), cos(time * 0.6 + fiberPhase + progress * 5.0));
        vec4 point = modelViewMatrix * vec4(position + drift, 1.0);
        vec3 direction = mat3(modelViewMatrix) * tangent;
        // Differentiate the perspective projection as well as the 3D curve.
        // Using direction.xy alone flips ribbons when a curve points at the lens.
        vec2 projectedTangent = direction.xy * -point.z + point.xy * direction.z;
        vec2 normal = vec2(-projectedTangent.y, projectedTangent.x);
        normal /= max(length(normal), 0.0001);
        float baseWidth = thickness * (1.0 + 0.5 * smoothstep(30.0, 110.0, projectionScale / max(-point.z, 0.1)));
        float blur = min(abs(blurScale * (1.0 - focusDepth / -point.z)) * 0.35, 4.0);
        vBaseWidth = baseWidth; vBlur = blur; vWidth = baseWidth + blur;
        point.xy += normal * side * vWidth * -point.z / projectionScale;
        vSide = side; vProgress = progress;
        gl_Position = projectionMatrix * point;
      }
    `,
    fragmentShader: `
      uniform float emphasis;
      uniform float visibility;
      uniform float phase;
      uniform float time;
      uniform vec3 sourceColor, targetColor, accent;
      varying float vSide;
      varying float vProgress;
      varying float vBlur, vWidth, vBaseWidth;
      void main() {
        float distance = abs(vSide) * vWidth;
        float sharp = exp(-distance * distance / (vBaseWidth * vBaseWidth) * 1.5);
        float optical = sqrt(max(0.0, 1.0 - distance * distance / max(vBlur * vBlur, 0.01))) * min(1.0, vBaseWidth * 1.27 / max(vBlur, 0.65));
        float strand = mix(sharp, optical, smoothstep(0.4, 1.2, vBlur));
        float irregular = 0.5 + 0.3 * sin(vProgress * 17.0 + phase) + 0.2 * sin(vProgress * 31.0 + phase * 0.7);
        float fade = mix(0.52, 1.0, smoothstep(0.05, 0.95, irregular));
        float pulse = 0.9 + 0.1 * sin(vProgress * 9.0 - time * 1.3 + phase);
        float endpoint = smoothstep(0.0, 0.025, vProgress) * smoothstep(0.0, 0.025, 1.0 - vProgress);
        float alpha = strand * fade * visibility * pulse * mix(0.24, 1.0, endpoint);
        if (alpha < 0.002) discard;
        vec3 baseColor = mix(sourceColor, targetColor, vProgress);
        gl_FragColor = vec4(mix(baseColor, accent, emphasis * 0.9), min(alpha, 0.92));
        #include <colorspace_fragment>
      }
    `,
  });
}

/** Clean straight two-endpoint ribbon between semantically linked constellation nodes. */
export function constellationLineGeometry(from: THREE.Vector3, to: THREE.Vector3): THREE.BufferGeometry {
  const tangent = to.clone().sub(from);
  if (tangent.lengthSq() > 0) tangent.normalize();
  else tangent.set(1, 0, 0);
  const positions: number[] = [];
  const tangents: number[] = [];
  const sides: number[] = [];
  const progress: number[] = [];
  for (const [t, point] of [[0, from], [1, to]] as const) {
    for (const side of [-1, 1]) {
      positions.push(point.x, point.y, point.z);
      tangents.push(tangent.x, tangent.y, tangent.z);
      sides.push(side);
      progress.push(t);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("tangent", new THREE.Float32BufferAttribute(tangents, 3));
  geometry.setAttribute("side", new THREE.Float32BufferAttribute(sides, 1));
  geometry.setAttribute("progress", new THREE.Float32BufferAttribute(progress, 1));
  geometry.setIndex([0, 1, 2, 1, 3, 2]);
  return geometry;
}

/** Crisp straight hairline filament shader without sinusoidal wobble or shimmering pulse. */
export function constellationLineMaterial(motion: CloudMotion): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      projectionScale: motion.projectionScale,
      emphasis: { value: 0 },
      visibility: { value: 1 },
      sourceColor: { value: new THREE.Color() },
      targetColor: { value: new THREE.Color() },
      accent: { value: new THREE.Color() },
      sourceOffset: { value: new THREE.Vector3() },
      targetOffset: { value: new THREE.Vector3() },
      focusDepth: motion.focusDepth,
      blurScale: motion.blurScale,
    },
    vertexShader: `
      uniform float projectionScale;
      uniform float emphasis;
      uniform float focusDepth, blurScale;
      uniform vec3 sourceOffset, targetOffset;
      attribute vec3 tangent;
      attribute float side;
      attribute float progress;
      varying float vSide;
      varying float vBlur, vWidth, vBaseWidth;
      void main() {
        vec3 drift = mix(sourceOffset, targetOffset, progress);
        vec4 point = modelViewMatrix * vec4(position + drift, 1.0);
        vec3 direction = mat3(modelViewMatrix) * tangent;
        vec2 projectedTangent = direction.xy * -point.z + point.xy * direction.z;
        vec2 normal = vec2(-projectedTangent.y, projectedTangent.x);
        normal /= max(length(normal), 0.0001);
        float baseWidth = mix(0.46, 0.82, emphasis);
        float blur = min(abs(blurScale * (1.0 - focusDepth / max(-point.z, 0.2))) * 0.3, 3.2);
        vBaseWidth = baseWidth;
        vBlur = blur;
        vWidth = baseWidth + blur;
        point.xy += normal * side * vWidth * max(-point.z, 0.1) / projectionScale;
        vSide = side;
        gl_Position = projectionMatrix * point;
      }
    `,
    fragmentShader: `
      uniform float emphasis;
      uniform float visibility;
      uniform vec3 accent;
      varying float vSide;
      varying float vBlur, vWidth, vBaseWidth;
      void main() {
        float distance = abs(vSide) * vWidth;
        float sharp = exp(-distance * distance / max(0.05, vBaseWidth * vBaseWidth) * 1.4);
        float optical = sqrt(max(0.0, 1.0 - distance * distance / max(vBlur * vBlur, 0.01))) * min(1.0, vBaseWidth * 1.27 / max(vBlur, 0.65));
        float strand = mix(sharp, optical, smoothstep(0.4, 1.2, vBlur));
        float alpha = strand * visibility;
        if (alpha < 0.002) discard;
        vec3 restInk = vec3(0.72, 0.75, 0.77);
        gl_FragColor = vec4(mix(restInk, accent, emphasis * 0.78), min(alpha, 0.55));
        #include <colorspace_fragment>
      }
    `,
  });
}
