import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { createStreamSender } from "@aksharp5/glass";

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ["--mute-audio"],
});
const viewer = await readFile(new URL("./viewer.html", import.meta.url));
const library = await readFile(new URL(import.meta.resolve("@aksharp5/glass")));
const page = await readFile(new URL("./page.html", import.meta.url), "utf8");
const server = createServer((req, res) => {
  if (req.url === "/glass.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" }).end(library);
  } else if (req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(viewer);
  } else {
    res.writeHead(404).end();
  }
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
const viewport = { width: 1100, height: 720 };

async function stream(socket) {
  const tab = await browser.newPage({ viewport });
  let deadline;
  socket.once("close", () => {
    clearTimeout(deadline);
    void tab.close();
  });
  if (socket.readyState !== socket.OPEN) return tab.close();

  await tab.setContent(page);
  const cdp = await tab.context().newCDPSession(tab);
  let outstanding = 0;
  function watchPeer() {
    clearTimeout(deadline);
    if (outstanding) deadline = setTimeout(() => socket.terminate(), 10_000);
  }
  const sender = createStreamSender((chunk) => {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > 2 * 1024 * 1024) return socket.terminate();
    socket.send(chunk);
    if (++outstanding === 1) watchPeer();
  });

  cdp.on("Page.screencastFrame", ({ data, sessionId }) => {
    void cdp.send("Page.screencastFrameAck", { sessionId }).catch(fail);
    sender.push(Buffer.from(data, "base64"));
  });

  function fail(error) {
    if (socket.readyState !== socket.OPEN) return;
    console.error(error);
    socket.close(1011);
  }

  socket.on("message", (bytes) => {
    const message = bytes.toString();
    if (message === "ack" || message === "refresh") {
      if (!outstanding) return socket.close(1002);
      outstanding--;
      watchPeer();
      sender.reply(message);
    } else if (message.startsWith("text:")) {
      void tab.keyboard.insertText(message.slice(5)).catch(fail);
    } else if (["Enter", "Backspace", "ArrowLeft", "ArrowRight"].includes(message)) {
      void tab.keyboard.press(message).catch(fail);
    } else if (/^click:\d+,\d+$/.test(message)) {
      const [x, y] = message.slice(6).split(",").map(Number);
      void tab.mouse.click(x, y).catch(fail);
    } else if (/^scroll:-?\d+$/.test(message)) {
      void tab.mouse.wheel(0, Number(message.slice(7))).catch(fail);
    }
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 85 });
}

server.on("upgrade", (request, socket, head) => {
  const host = "127.0.0.1:" + server.address().port;
  if (request.headers.host !== host || request.headers.origin !== "http://" + host) {
    return socket.destroy();
  }
  sockets.handleUpgrade(request, socket, head, (ws) => {
    ws.on("error", () => ws.terminate());
    stream(ws).catch((error) => {
      if (ws.readyState !== ws.OPEN) return;
      console.error(error);
      ws.close(1011);
    });
  });
});
server.listen(0, "127.0.0.1", () => {
  console.log("http://127.0.0.1:" + server.address().port);
});
browser.on("disconnected", () => {
  for (const client of sockets.clients) client.terminate();
  server.close();
});
