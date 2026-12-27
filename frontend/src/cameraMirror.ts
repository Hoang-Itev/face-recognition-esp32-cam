// Pose IDs and uploaded frames always stay in sensor coordinates. Mirror the
// video and its geometry together. Call resetTransform before painting text.
export function drawMirrorFrame(
  ctx: CanvasRenderingContext2D, bitmap: ImageBitmap, width: number, height: number, reflect = true
) {
  if (reflect) ctx.setTransform(-1, 0, 0, 1, width, 0);
  else ctx.resetTransform();
  ctx.drawImage(bitmap, 0, 0, width, height);
}

// Only translate the two turn prompts emitted by the camera API. Preserve
// hold/timeout messages and the server's remaining-seconds suffix.
export function mirrorInstruction(text: string): string {
  return text.replace(/^Quay (?:đầu sang )?(trái|phải)(?=$|\s*\(\d+s\)$)/iu,
    (_, side: string) => side.toUpperCase() === "TRÁI" ? "Quay đầu sang PHẢI" : "Quay đầu sang TRÁI");
}

// Some modules deliver an already mirrored JPEG. Calibrate the display only.
export function reflectCamera(id: string) {
  return localStorage.getItem("camera.preMirrored." + id) !== "yes";
}
export function reverseCamera(id: string) {
  localStorage.setItem("camera.preMirrored." + id, reflectCamera(id) ? "yes" : "no");
}
