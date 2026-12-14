/**
 * For sources that control JPEG encoding. Prepend this many copies of
 * the first row before encoding, then display the bottom viewport rows.
 * Supply tightly packed four-byte pixels, once per capture in order.
 */
export function createScrollPadding() {
    let rows = new Map();
    let previousWidth = 0;
    let previousHeight = 0;
    let top = 0;
    return function padding({ data, width, height }) {
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
            width < 1 || height < 1 || data.length !== 4 * width * height) {
            throw new RangeError("Expected packed four-byte pixels");
        }
        if (width !== previousWidth || height !== previousHeight) {
            previousWidth = width;
            previousHeight = height;
            rows.clear();
            top = 0;
        }
        const next = new Map();
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const step = Math.max(1, Math.floor(width / 24));
        for (let y = 0; y < height; y++) {
            let hash = 1;
            for (let x = step >>> 1; x < width; x += step) {
                hash = Math.imul(hash ^ view.getUint32((y * width + x) * 4, true), 16777619);
            }
            // Repeated rows, such as blank backgrounds, give no reliable offset.
            next.set(hash, next.has(hash) ? -1 : y);
        }
        // Preserve the position of matching content within a 16-row JPEG
        // coding unit. The viewer crops the actual padding regardless of votes.
        const votes = new Uint32Array(16);
        for (const [hash, y] of next) {
            const old = rows.get(hash);
            if (y >= 0 && old !== undefined && old >= 0)
                votes[(old + top - y) & 15]++;
        }
        rows = next;
        for (let i = 0; i < votes.length; i++) {
            if (votes[i] > height / 16 && votes[i] > votes[top])
                top = i;
        }
        return top;
    };
}
