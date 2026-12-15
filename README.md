# Glass

Glass streams browser screenshots over an ordered binary connection. The viewer recovers the exact JPEG you send, so you can keep your image decoder, canvas and input coordinates. Glass has no runtime dependencies.

When a few characters change, Glass can reuse most of the previous image. When scrolling or animation changes the whole screen, it sends the new image in chunks. That lets the sender keep the link busy while limiting how much stale work gets queued.

Glass works best for interactive pages with regions that stay still. For continuous video, expect little reuse and extra CPU work. The library never changes resolution, image quality or capture rate.

## Try it locally

Use Node.js 22 or newer and a local Chromium executable. From the checkout, run

```sh
npm ci
CHROMIUM="$(command -v chromium)" npm run example
```

Open the printed loopback URL. Type a note, check an item and scroll. The demo runs Chromium locally and allows up to eight viewers. Each viewer gets a fresh page. Reloading starts over.

Set `CHROMIUM` to the executable path on your system. If you already have the matching Playwright Chromium installation, omit the variable.

## Add to an existing preview

Install from Git with `npm install github:AksharP5/glass`. The package includes JavaScript and TypeScript declarations and runs no install scripts. There is no registry release.

The wire format is experimental. Pin the same commit at both ends by appending `#<commit>` to the Git dependency.

Create a sender per viewer. This example uses a dedicated WebSocket and an existing Chromium screencast.

```js
import { createStreamSender } from "@aksharp5/glass";

const sender = createStreamSender(chunk => socket.send(chunk));
socket.on("message", data => {
  const reply = data.toString();
  if (reply === "ack" || reply === "refresh") sender.reply(reply);
});

// Inside your Page.screencastFrame handler
sender.push(Buffer.from(frame.data, "base64"));
```

You can reuse the capture buffer as soon as `push` returns. Keep acknowledging capture events to Chromium. The viewer's replies control a separate queue. The sender can send multiple messages per image, including an empty latency probe.

In the browser, reconstruct every message in order. Reply once, synchronously, **including for empty messages**. Only complete images go to your painter.

```js
import { createStreamDecoder } from "@aksharp5/glass";

const decoder = createStreamDecoder();
socket.binaryType = "arraybuffer";
socket.onmessage = ({ data }) => {
  const jpeg = decoder.decode(new Uint8Array(data));
  socket.send(jpeg === null ? "refresh" : "ack");
  if (jpeg) painter.paint(jpeg);
};
```

An `undefined` result means the decoder needs more data. A `null` result requests a full reference. The sender can supply it even if capture has stopped.

Keep one image decode in progress and only the newest waiting image. Skipping an obsolete paint is safe after reconstruction. See the [sender](example/server.js) and [viewer](example/viewer.html) for a working example with disconnect handling.

## If you control JPEG encoding

Skip this section for Chromium screencasts. If you have raw pixels, you can help Glass reuse content when the page scrolls by an arbitrary number of pixels.

```js
import { createScrollPadding } from "@aksharp5/glass/scroll";

const padding = createScrollPadding(); // once per capture source
const top = padding({ data, width, height }); // once per frame, before encoding
```

Pass tightly packed four-byte pixels, such as RGBA or BGRA. Prepend `top` copies of the first row and encode the full `width × (height + top)` image. Use fixed Huffman tables if your encoder supports them. Send the JPEG through the same sender.

Keep the viewer canvas at the original viewport size. Draw with `context.drawImage(bitmap, 0, canvas.height - bitmap.height)` to clip the extra rows. Use this only when the viewer knows the viewport size for each frame.

The helper samples each row and looks for matching content in the previous capture. It chooses 0 to 15 extra rows to keep that content aligned with JPEG coding units. It retains row fingerprints, never the pixels. A resize resets the alignment.

## Other send policies

- **One image at a time.** Pair `createSender(send)` with `createDecoder()`. Use the same `push`, `reply` and `decode` calls. Each packet is one image. You can wait until paint to acknowledge it, at the cost of a round trip per image.
- **Your own backpressure.** Pair `createEncoder()` with `createDecoder()`. Call `encoder.encode(jpeg)` only after selecting an image for transmission. Send the returned `Uint8Array` as one message. If the decoder returns `null`, send `encoder.refresh()` or `encoder.refresh(newJpeg)`. The encoder queues nothing.

## Connection and memory limits

Use a reliable, ordered connection. Create a fresh pair on reconnect and discard unfinished paints from the old connection. Size the canvas from the reconstructed image and map input to the remote viewport. A resize needs no reset.

- Each image must contain 1 byte to 8 MiB. Limit incoming stream messages to 256 KiB plus eight bytes. For the single-packet APIs the limit is 8 MiB plus eight bytes.
- Invalid lengths and malformed copy instructions throw `RangeError`. Close the connection on protocol errors, failed writes or a stalled peer. Sequence numbers detect gaps within a stream. They do not authenticate data or identify streams.
- Each end retains one reference. The encoder uses a 256 KiB lookup table. The stream sender can hold one unfinished packet and one waiting capture. The receiver assembles one packet at a time. Allow additional space for temporary buffers, the transport and decoded pixels.

## How it works

A small edit can shift the remaining compressed bits out of byte alignment. Glass indexes short sequences from the previous image at all eight bit offsets. It spaces samples farther apart on large images to keep the index the same size. For compatible JPEG scans it removes escape bytes while matching and restores them on receipt.

Even one keystroke can change the Huffman codes throughout a JPEG. For similar baseline JPEGs, Glass can rewrite the previous scan with the new codes to find more matches. Glass skips this extra pass for small patches. The one-shot encoder uses a size-scaled floor for the same decision, so it does not spend a full-scan rewrite — on both ends — to save a few kilobytes. The stream sender also skips it for patches it expects to transfer quickly. Glass verifies each match against the incoming bytes. If a patch would save less than 10%, the sender sends a full image.

The stream sender times replies to adapt chunk size. It allows up to five messages awaiting acknowledgement. Small patches that fit in one chunk of at most 32 KiB use this window directly. Other images have a second limit. With two in flight, the sender starts a third only if the full image fits in a single chunk.

When a burst starts, an empty message helps separate round-trip time from image transfer time. If its reply is late, Glass can send one more probe and keep the next capture over 32 KiB replaceable. During a long transfer, similar delays across two rounds of replies can also signal a change in round-trip time.

When the queue empties after a slow reply, Glass can send up to 16 empty probes to keep the connection active through a short pause. It sends one at a time and stops when a reply takes less than 80 ms. New images can go out immediately. There is no periodic keepalive.

When a newer full image is smaller than the unsent part of a packet, it can replace the partial transfer. The replacement always starts a new reference. Sending more intermediate images can use more bandwidth than waiting for each frame to arrive.

## Development

Edit the TypeScript in `src/` and run `npm test`. This rebuilds `dist/` and runs the tests. Commit the rebuilt files with your changes so Git installs work with build scripts disabled.

[MIT license](LICENSE)
