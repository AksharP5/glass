type Frame = {
    width: number;
    height: number;
    data: Uint8Array | Uint8ClampedArray;
};
/**
 * For sources that control JPEG encoding. Prepend this many copies of
 * the first row before encoding, then display the bottom viewport rows.
 * Supply tightly packed four-byte pixels, once per capture in order.
 */
export declare function createScrollPadding(): ({ data, width, height }: Frame) => number;
export {};
