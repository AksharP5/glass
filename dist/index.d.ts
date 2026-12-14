/** One encoder per ordered stream. Only encode frames selected for transmission. */
export declare function createEncoder(): {
    encode(frame: Uint8Array): Uint8Array<ArrayBuffer>;
    /** Send this reply when a decoder loses its reference, even if capture is idle. */
    refresh(frame?: Uint8Array): Uint8Array<ArrayBuffer>;
};
/** Reconstruct every message in order before dropping frames for display. */
export declare function createDecoder(): {
    /** A null result requires a refresh. Malformed messages throw RangeError. */
    decode(bytes: Uint8Array): Uint8Array<ArrayBuffer> | null;
};
/** A one-frame send window for hosts without their own backpressure. */
export declare function createSender(send: (packet: Uint8Array<ArrayBuffer>) => void): {
    push(frame: Uint8Array): void;
    /** Reply exactly once per packet, over the same ordered connection. */
    reply(message: "ack" | "refresh"): void;
};
/** Pipeline bounded chunks over an ordered connection with one reply per message. */
export declare function createStreamSender(send: (chunk: Uint8Array<ArrayBuffer>) => void): {
    push(frame: Uint8Array): void;
    reply(message: "ack" | "refresh"): void;
};
/** Decode every chunk in arrival order, including empty latency probes. */
export declare function createStreamDecoder(): {
    /** Undefined means wait for more data. Null requests a new reference. */
    decode(chunk: Uint8Array): Uint8Array<ArrayBuffer> | null | undefined;
};
