import * as THREE from "three";

const WORLD_TO_MM = 12;
const SENSOR_HEIGHT_MM = 24;

/** Signed thin-lens circle of confusion in CSS pixels; negative is before the focal plane. */
export function cloudCircleOfConfusion(depth: number, focus: number, fov: number, height: number, fstop = 1.4): number {
  const focalLength = SENSOR_HEIGHT_MM / (2 * Math.tan(THREE.MathUtils.degToRad(fov) / 2));
  const object = Math.max(depth * WORLD_TO_MM, focalLength + 1), subject = Math.max(focus * WORLD_TO_MM, focalLength + 1);
  return focalLength ** 2 * (object - subject) / (fstop * (subject - focalLength) * object) * height / SENSOR_HEIGHT_MM / 2;
}
