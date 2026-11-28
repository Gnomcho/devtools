import type { Renderer, TextureSource, WebGLRenderer, WebGPURenderer } from 'pixi.js';

/**
 * What backs a texture source. Previews of `image` and `video` come from the resource itself; a
 * canvas may be pooled and cleared or redrawn after upload (canvas Text does exactly that), so it
 * and everything without a CPU copy (render textures, filter scratch textures) is read back from
 * the GPU instead.
 */
export type TextureKind = 'image' | 'video' | 'canvas' | 'text' | 'render' | 'buffer' | 'compressed' | 'unknown';

/** Formats whose texels read back as 4 bytes of RGBA (or BGRA) per pixel. */
const READABLE_FORMATS = new Set(['rgba8unorm', 'rgba8unorm-srgb', 'bgra8unorm', 'bgra8unorm-srgb']);

export function getResourceKind(source: TextureSource): TextureKind {
  const resource = source.resource as any;

  if (source.uploadMethodId === 'compressed') return 'compressed';
  if (!resource) return 'render';
  if (ArrayBuffer.isView(resource) || Array.isArray(resource)) return 'buffer';
  // instanceof breaks across iframes, so duck-type the DOM resources
  if (typeof resource.getContext === 'function') return 'canvas';
  if (resource.tagName === 'VIDEO' || source.uploadMethodId === 'video') return 'video';
  if (resource.tagName === 'IMG' || typeof resource.close === 'function') return 'image';
  if (source.uploadMethodId === 'image') return 'image';

  return 'unknown';
}

/** The renderer's GPU object for a source, for any v8 version (8.15 moved it onto the source). */
export function getGpuData(renderer: Renderer, source: TextureSource): any {
  const perSource = (source as any)._gpuData?.[renderer.uid];
  if (perSource) return perSource;
  const system = renderer.texture as any;

  return system._glTextures?.[source.uid] ?? system._gpuSources?.[source.uid] ?? null;
}

export function fitSize(width: number, height: number, maxSize: number) {
  const scale = Math.min(1, maxSize / Math.max(width, height, 1));

  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Premultiplied GPU pixels to the straight alpha an image wants. A pixel with colour but no alpha is
 * additive light: drawn with alpha 0 so it adds to whatever is under it, which is how additive sprites
 * batch with normal ones. As is, it would show as nothing at all, so it is shown as light instead, as
 * opaque as it is bright.
 */
function unpremultiply(data: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 4) {
    let a = data[i + 3];
    if (a === 255) continue;
    if (a === 0) {
      a = Math.max(data[i], data[i + 1], data[i + 2]);
      if (a === 0) continue;
      data[i + 3] = a;
    }
    const f = 255 / a;
    data[i] = data[i] * f;
    data[i + 1] = data[i + 1] * f;
    data[i + 2] = data[i + 2] * f;
  }
}

function swizzleBgra(data: Uint8ClampedArray) {
  for (let i = 0; i < data.length; i += 4) {
    const b = data[i];
    data[i] = data[i + 2];
    data[i + 2] = b;
  }
}

/** GPU copies are premultiplied unless the texture was uploaded straight and still owns that resource. */
function isPremultipliedOnGpu(source: TextureSource) {
  return !source.resource || source.alphaMode !== 'no-premultiply-alpha';
}

export class PreviewEncoder {
  private _canvas = document.createElement('canvas');
  private _scratch = document.createElement('canvas');

  /** Draws `image` scaled into `width` x `height` and encodes it. */
  public fromImage(image: CanvasImageSource, width: number, height: number): string {
    const canvas = this._canvas;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);

    return this._encode(canvas);
  }

  /** Encodes raw RGBA pixels, scaling them to `width` x `height` when they are larger. */
  public fromPixels(pixels: ImageData, width: number, height: number): string {
    if (pixels.width === width && pixels.height === height) {
      const canvas = this._canvas;
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d')!.putImageData(pixels, 0, 0);

      return this._encode(canvas);
    }

    const scratch = this._scratch;
    scratch.width = pixels.width;
    scratch.height = pixels.height;
    scratch.getContext('2d')!.putImageData(pixels, 0, 0);
    const url = this.fromImage(scratch, width, height);
    // don't hold on to a big backing store between previews
    scratch.width = scratch.height = 1;

    return url;
  }

  private _encode(canvas: HTMLCanvasElement) {
    // WebP keeps alpha and is several times smaller than PNG, which keeps the devtools bridge light
    return canvas.toDataURL('image/webp', 0.92);
  }
}

/**
 * Copies a texture's level 0 out of WebGL, downscaled on the GPU when WebGL 2 is available.
 * Every binding it touches is put back, so Pixi's cached GL state stays valid.
 */
export function readGlTexture(
  renderer: WebGLRenderer,
  source: TextureSource,
  width: number,
  height: number,
): ImageData | null {
  const gl = renderer.gl as WebGL2RenderingContext;
  const glTexture = getGpuData(renderer, source);

  if (!glTexture?.texture || gl.isContextLost()) return null;
  if (glTexture.target !== undefined && glTexture.target !== gl.TEXTURE_2D) return null;
  if (!READABLE_FORMATS.has(source.format)) return null;

  const srcWidth = glTexture.width > 0 ? glTexture.width : source.pixelWidth;
  const srcHeight = glTexture.height > 0 ? glTexture.height : source.pixelHeight;
  const isGl2 = renderer.context.webGLVersion === 2;
  const blit = isGl2 && (width < srcWidth || height < srcHeight);
  const outWidth = blit ? width : srcWidth;
  const outHeight = blit ? height : srcHeight;

  // without WebGL 2 the whole level is read, so keep that bounded
  if (outWidth * outHeight > 4096 * 4096) return null;

  const prevRead = gl.getParameter(isGl2 ? gl.READ_FRAMEBUFFER_BINDING : gl.FRAMEBUFFER_BINDING);
  const prevDraw = isGl2 ? gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) : prevRead;
  const prevRenderbuffer = gl.getParameter(gl.RENDERBUFFER_BINDING);
  const prevPackBuffer = isGl2 ? gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) : null;
  const prevPackAlignment = gl.getParameter(gl.PACK_ALIGNMENT);
  const scissor = gl.isEnabled(gl.SCISSOR_TEST);

  const srcFramebuffer = gl.createFramebuffer();
  let dstFramebuffer: WebGLFramebuffer | null = null;
  let dstRenderbuffer: WebGLRenderbuffer | null = null;
  let pixels: Uint8Array | null = null;

  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, srcFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, glTexture.texture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return null;

    if (isGl2 && prevPackBuffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    if (prevPackAlignment !== 4) gl.pixelStorei(gl.PACK_ALIGNMENT, 4);

    if (blit) {
      dstRenderbuffer = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, dstRenderbuffer);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, outWidth, outHeight);
      dstFramebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstFramebuffer);
      gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, dstRenderbuffer);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFramebuffer);
      if (scissor) gl.disable(gl.SCISSOR_TEST);
      gl.blitFramebuffer(0, 0, srcWidth, srcHeight, 0, 0, outWidth, outHeight, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, dstFramebuffer);
    }

    pixels = new Uint8Array(outWidth * outHeight * 4);
    gl.readPixels(0, 0, outWidth, outHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  } finally {
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    if (prevPackAlignment !== 4) gl.pixelStorei(gl.PACK_ALIGNMENT, prevPackAlignment);
    if (isGl2) {
      if (prevPackBuffer) gl.bindBuffer(gl.PIXEL_PACK_BUFFER, prevPackBuffer);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevRead);
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, prevRenderbuffer);
    gl.deleteFramebuffer(srcFramebuffer);
    if (dstFramebuffer) gl.deleteFramebuffer(dstFramebuffer);
    if (dstRenderbuffer) gl.deleteRenderbuffer(dstRenderbuffer);
  }

  if (!pixels) return null;

  // texture row 0 is the top of the image for uploads and Pixi render textures alike, so no flip
  const data = new Uint8ClampedArray(pixels.buffer);
  if (isPremultipliedOnGpu(source)) unpremultiply(data);

  return new ImageData(data, outWidth, outHeight);
}

/** Copies a texture's level 0 out of WebGPU. Asynchronous, since buffers can only be mapped that way. */
export async function readGpuTexture(renderer: WebGPURenderer, source: TextureSource): Promise<ImageData | null> {
  const gpuData = getGpuData(renderer, source);
  const texture: GPUTexture | undefined = gpuData?.gpuTexture ?? gpuData;
  const device: GPUDevice | undefined = (renderer as any).gpu?.device;

  if (!texture || !device || typeof texture.createView !== 'function') return null;
  if (!READABLE_FORMATS.has(texture.format) || texture.sampleCount > 1 || texture.dimension !== '2d') return null;
  if (!(texture.usage & GPUTextureUsage.COPY_SRC)) return null;

  const width = texture.width;
  const height = texture.height;
  if (width * height > 4096 * 4096) return null;

  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  try {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, { width, height });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);

    const mapped = new Uint8Array(buffer.getMappedRange());
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      data.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    buffer.unmap();

    if (texture.format.startsWith('bgra')) swizzleBgra(data);
    if (isPremultipliedOnGpu(source)) unpremultiply(data);

    return new ImageData(data, width, height);
  } finally {
    buffer.destroy();
  }
}

/** Raw RGBA buffers (Texture.WHITE and friends) can be shown without touching the GPU. */
export function readBufferResource(source: TextureSource): ImageData | null {
  const resource = source.resource as ArrayBufferView;
  if (!READABLE_FORMATS.has(source.format) || !ArrayBuffer.isView(resource)) return null;

  const width = source.pixelWidth;
  const height = source.pixelHeight;
  const byteLength = width * height * 4;
  if (resource.byteLength < byteLength) return null;

  const data = new Uint8ClampedArray(byteLength);
  data.set(new Uint8Array(resource.buffer, resource.byteOffset, byteLength));
  if (source.format.startsWith('bgra')) swizzleBgra(data);

  return new ImageData(data, width, height);
}
