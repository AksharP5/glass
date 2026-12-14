# Glass

Glass sends changes between consecutive browser screenshots over an ordered binary connection. The viewer recovers the exact JPEG that Chromium produced. It can keep using its existing image decoder, canvas and input coordinates.

Use Glass if you already send screenshots and much of the page stays still during edits. Continuous animation, video and irregular scrolling often leave little to reuse. Glass adds CPU work and can send a full image with an eight-byte header in those cases. It has no runtime dependencies.

## Try it locally

With Node.js 22 or newer and a local Chromium executable, run these commands from the checkout.

```sh
npm ci
CHROMIUM="$(command -v chromium)" npm run example
```

Open the printed loopback URL. Type a note, check an item and scroll. The page runs in a separate Chromium process. Each viewer gets a fresh page. Reloading starts over.

Set `CHROMIUM` to the executable path on your system. If you already have the matching Playwright Chromium installation, omit the variable.

## Add to an existing preview

Install from Git with `npm install github:AksharP5/glass`. There is no registry release. Pin a commit for reproducible builds and use the same version at both ends.

For a WebSocket dedicated to frames, create one sender per viewer. Pass it the JPEG bytes from your capture callback.

```js
import { createSender } from "@aksharp5/glass";

const sender = createSender(packet => socket.send(packet));
socket.on("message", data => {
  const reply = data.toString();
  if (reply === "ack" || reply === "refresh") sender.reply(reply);
});

// Inside the Page.screencastFrame handler
sender.push(Buffer.from(frame.data, "base64"));
```

Keep acknowledging capture events to Chromium. The viewer's reply controls a separate queue. While a packet is outstanding, the sender keeps only the newest waiting image.

In the browser, give the reconstructed bytes to your existing painter.

```js
import { createDecoder } from "@aksharp5/glass";

const decoder = createDecoder();
socket.binaryType = "arraybuffer";
socket.onmessage = async ({ data }) => {
  const jpeg = decoder.decode(new Uint8Array(data));
  if (!jpeg) return socket.send("refresh");
  await paint(jpeg);
  socket.send("ack");
};
```

Acknowledge once per packet. Waiting for paint bounds display work but limits throughput to one frame per round trip plus paint time. For an existing pipeline that already bounds decode work, you can acknowledge after reconstruction. See the [sender](example/server.js) and [viewer](example/viewer.html) for a complete example.

### If you already manage backpressure

Use `createEncoder()` in place of `createSender()`. Call `encoder.encode(jpeg)` only when you have selected an image for transmission. Send the returned `Uint8Array` as one binary message. The encoder queues nothing.

- Drop obsolete captures **before** encoding. On the viewer, reconstruct every packet in order **before** skipping obsolete paints. A decoded image can be transferred to a worker without changing the reference.
- If `decode` returns `null`, request a full frame. Send `encoder.refresh()` even if the page is now idle. To replace the reference with a new capture, use `encoder.refresh(jpeg)`.
- Keep latency probes and other control messages separate. If you estimate available bandwidth, a quick acknowledgement of a tiny patch tells you little about how fast a full image will arrive.

### Stream contract

Use a reliable, ordered connection. Create a fresh pair on reconnect and discard unfinished paints from the old connection. A resize needs no special handling. Size the canvas from the reconstructed image and map input to the remote viewport.

Each image must contain 1 byte to 8 MiB. Limit incoming messages to 8 MiB plus eight bytes. Invalid sizes or malformed runs throw `RangeError`. Close the connection on protocol errors, failed writes or a stalled peer. Sequence numbers detect gaps within a stream. They do not authenticate data or identify streams.

The encoder and decoder each retain one image. The encoder also holds a 256 KiB lookup table. The optional sender can retain one more waiting image. Allow additional space for packet buffers and image decoding.

## How it works

In a JPEG, changing a few characters can shift the remaining compressed bits out of byte alignment. Glass indexes short sequences from the previous image at all eight bit offsets. It samples the new image, verifies candidate matches byte for byte, and sends copy instructions interleaved with literal bytes. A patch must save at least 10% of the payload. Otherwise the new image becomes a full reference. Glass never decodes pixels, changes quality or chooses a frame rate.

Run `npm test` to build and test the library. The wire format is experimental.

[MIT license](LICENSE)
