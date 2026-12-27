import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import type { ImageProcessor } from '@earendil-works/pi-durable/tools';

let sharedNodeImageProcessorPromise: Promise<ImageProcessor> | undefined;

/**
 * Lazily instantiates and caches the shared worker-thread WASM `ImageProcessor`
 * (`@earendil-works/pi-durable/images/pi-images/node`) reused across `Orchestrator`,
 * `Subagent`, `createReadTool({ images })`, `createFitImagesExtension`, and Feishu attachment staging.
 */
export function getSharedNodeImageProcessor(): Promise<ImageProcessor> {
  if (!sharedNodeImageProcessorPromise) {
    sharedNodeImageProcessorPromise = createNodePiImages().catch((err) => {
      sharedNodeImageProcessorPromise = undefined;
      throw err;
    });
  }
  return sharedNodeImageProcessorPromise;
}
