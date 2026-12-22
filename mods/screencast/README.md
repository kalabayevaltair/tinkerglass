# Screen Cast

The drone's video on a PC, over USB or the network (Wi-Fi, through the Network mod), from one of two sources:

- **liveview** (default): the stream the goggles already encode for the phone app: the drone's
  video composited with the OSD, H.264 1920x1080, taken from DJI's media data service and
  forwarded unchanged. Nothing is captured or encoded by us. If it cannot start (other firmware,
  no frames within 4 s), the PC shows why.
- **drone**: the camera picture alone, without OSD, menus or picture-in-picture, as raw NV12
  frames (1440x1080 from the O3 and O4 air units; the size is whatever the decoder produces). The goggles
  decode the radio stream for the display; the bridge takes the decoded frames from that
  decoder's media data channel (`zv900_liveview_pigeon_chn`; `liveview_wlvdec_chn` gave no
  frames). There is no encoder in this path, so it is raw: the source runs at about 50 fps, which
  USB 2.0 cannot carry at full size (about 10 fps, 170 to 190 Mbit/s); the default 720x540 at 30 fps
  is about 125 Mbit/s and arrives with about 30 ms of delay. The bridge keeps only the newest
  frame when the PC is behind.

## Use

```sh
tg screencast                       # the liveview in an ffplay window (needs ffmpeg)
tg screencast --source=drone        # the camera picture, no OSD, raw NV12 in ffplay
tg screencast --source=drone --scale=1 --fps=10   # 1440x1080, what USB 2.0 carries of it
tg screencast --source=drone --out=cam.nv12       # record; play with: ffplay -f rawvideo -pixel_format nv12 -video_size 720x540 cam.nv12
tg screencast --tcp=7878            # serve 127.0.0.1:7878 to players (OBS, ffplay)
tg screencast --out=lv.h264         # record; play with: ffplay -f h264 lv.h264
tg screencast --stdout | ffmpeg -f h264 -i - -c copy lv.mp4
```

Or the Screen Cast panel in the web app (format "H.264 liveview", the default; "Drone camera"
is shown with a canvas conversion of the NV12 frames). The liveview decodes with WebCodecs, so
it needs a browser that has them, e.g. Chrome or Edge, and says so when it does not. Both start
the bridge through the control link and read its link stream, so the mods must be running (over
a USB link interface in the tinkerglass USB mode, or over ADB; `tg screencast` takes the second
interface when it is free, leaving the first to the web app). On the goggles, More → tinkerglass → Mods → Screen Cast
opens its page; OK on its **Screen Cast** switch starts the bridge too: a PC then has 30 s to connect.

`--tcp` listens on 127.0.0.1 only, but every program and every user account on this computer
that connects to the port gets the video; on a shared computer use ffplay, `--out` or `--stdout`.

`--source=drone` takes `--scale` (1: 1440x1080, 2: 720x540, the default, 4: 360x270) and `--fps`
(default 30, 1 to `limits.screencast_fps_max`, at most the source's rate). `--fps` is an average:
any N/fps seconds carry at most N+1 frames, and from the source's 20 ms grid the gaps between
frames vary (at 30 fps about 20 or 40 ms). The bridge answers
INFO only after the first frame is in, so it carries the real size, and ends the session with
"no video within 3 s" when neither channel delivers (drone off, no link).

`--source=liveview` takes neither: the stream has the size and rate the goggles encode it at,
and `tg screencast` refuses `--scale` and `--fps` with it. It is a
plain H.264 stream (High profile, IDR every 30 frames, SPS/PPS in front of every IDR), so any
player takes it; the first frame the PC gets is an IDR frame. The PC sees no gap inside a GOP:
when it reads too slowly the bridge drops what is queued and resumes at the next IDR frame
(under a second) instead of sending broken pictures.

The PC sends its source and frame settings in HELO. The goggles store only the network listener settings below.

## Stream health

Every second the bridge sends a `STAT` record (frames the source made, sent and dropped, queue
depth, bytes, smallest and largest frame, key frames, mean delay from a frame's stamp to the end
of its socket write, longest such write). On the link this is the socket to core.link, before its
USB write; on TCP it is the client socket, not delivery to the PC. The PC adds frames received
and shown, Mbit/s of video and of all reads, frame sizes, key-frame interval, frames its decoder
skipped, the decoder queue, and a latency estimate (the bridge's stamp to the picture on the
page; the offset between the two clocks comes from PING/PONG round trips, the shortest one
wins; the encoder's own delay and the display's are not included). The panel shows it with two
sparklines and one of five states: connecting, waiting (for a key frame), live, stalled (no
frame for 1 s), ended (with the reason). `tg screencast` prints the same as one line every 5 s.
The logic is [web/health.ts](web/health.ts), tested in `test/health.test.ts`; `test/cast.test.ts`
runs a whole session against a recorded stream (`web/replay.ts`), which is also what the web
app's `?demo=cast` plays (docs/dev.md).

## Encoder settings

None. The liveview's bitrate (20 Mbit/s cap), key-frame interval (30), frame rate and size are
DJI's encoder's (VC8000E in `dji_media_server`), configured when its pipeline starts. The
encoder component can change its bitrate and IDR period while running, but only its owner, inside
`dji_media_server`, can ask it: no binder, DUML or property interface reaches it from another
process, and changing the pipeline file is a write to `/system`. This mod offers no control for
them rather than a fake one.

## How it works

- **The bridge** connects only once a PC has said HELO and disconnects when the PC goes. Started
  for the link, it offers a stream (`tg_stream.h`, `run/screencast/stream.sock`) and serves the
  first PC that opens it (`StreamOpen "screencast"` on the client's connection: the web app's, or
  the one `tg screencast` holds as a program of its own). A newer Screen Cast
  bridge replaces an older one through `bridge.lock`: it signals the holder through a pidfd, only
  after checking that the lock's holder is a live process running the Screen Cast bridge binary.
  A bridge that cannot write its `ready` marker offers no stream and exits at once. PC Display
  streams on the link too, so both can run at the same time.
- **The liveview source** (`bridge/liveview.c`) subscribes to the media data channel of the phone
  app's liveview (`zv900_app_liveview_chn`, registration values under `liveview` in
  `contract/device.json`) through DJI's own client libraries, loaded at run time from
  `/system/lib64`. `dji_media_server` already encodes that stream whenever the liveview runs, so
  there is no toggle and no cost to it when nobody listens; the bridge subscribes only once a PC
  has said HELO and unsubscribes when it leaves. It reads, never writes: no file of DJI's is
  touched, the pipeline is not restarted, and the phone-app share is not switched. The library
  may refuse or change on another firmware: the session then ends with the reason (library or
  symbol missing, channel unavailable, service died).
- **The drone source** (`bridge/drone.c`, registration under `liveview_clean`; the shared client loading is
  `bridge/mdc.c`) subscribes like the liveview source but to a channel of `duss_frame_buffer`s. It
  maps each frame, copies the planes out (every `--scale`th pixel, at `--fps` on average) and
  unmaps inside the callback, because the library releases the buffer when the callback returns.
  It tries `liveview_wlvdec_chn` and then `zv900_liveview_pigeon_chn`, 3 s each, and logs the first
  frame's format, size, strides and plane count to the bridge log. The session ends with the
  reason on a missing library or symbol, an unavailable channel, no frame (no link), a changed
  frame size, or the service dying.
- **Home**: the bridge writes `status` in its run directory ([docs/mods.md](../../docs/mods.md),
  Home) while it runs: starting (amber), waiting for a PC on USB or a viewer on the network's
  address and port (blue), casting (green, with the stream format beside each viewer). It removes the file when it exits; the switch
  on its page is on while the file's `pid` lives.

## Over the network

The link is the [Network mod](../network/README.md)'s (Screen Cast requires it: a build or install
of Screen Cast carries it), and the Network switch is the only thing that turns it on: switch Network
on first (More → tinkerglass → Mods → Network, then OK on the switch at the top of its page; its Mode
setting picks hotspot or join), then the Screen Cast switch on its own page.
Screen Cast never starts a link and has no setting for one. When the link is up or coming up, the
menu entry reads `network status` (waiting while the link is starting) and serves the same
protocol as over USB (the wire format below, no new records) on TCP port `port` (47800) of the
link's address instead of the USB interface. With the Network switch off, the menu entry streams over
USB. Choosing the menu entry again stops the bridge (a watching PC gets DONE); the link stays up for
you to switch off. When the Network mod no longer holds that link (taken down, replaced, or
given up to DJI's own Wi-Fi, which may keep the address), the bridge closes its listeners and
ends the session. After 30 minutes without a casting PC or a discovery request on the link the
bridge exits. A tap in the menu serves the network; a launch request (`tg screencast` without
`--host` or `--discover`, the panel, `tg dev open`) starts the bridge for USB, replacing a running
one, unless it carries an argument: `--network` serves the network link and fails, without falling
back to USB, when the link is not up; `--stop` only stops a running bridge. `tg screencast --serve`
and `--stop` send those requests over ADB, so a cast can be started and ended from a script:

```sh
tg network --mode=hotspot --ap_psk='a long passphrase'  # or --mode=join --ssid=home --psk='…'
# on the goggles: More → tinkerglass → Mods → Network on, then Mods → Screen Cast on; on the PC:
tg screencast --host=192.168.4.1                    # hotspot, once the PC has joined the hotspot
tg screencast --discover                            # hotspot or join: finds the goggles
tg screencast --serve                               # start the network cast from the PC (ADB), instead of the switch on its page
tg screencast --stop                                # end it (a watching PC gets DONE; the link stays up)
```

A web page cannot play the network stream (a browser opens no raw TCP or UDP connections):
`tg screencast` receives it (ffplay, `--tcp` for OBS, `--out` to record); the panel's own viewer
always uses USB.

Changing `port`, `discovery` or `discovery_port` while serving updates the listeners without
restarting the session or interrupting a connected viewer. The panel saves a port only when it is
one (1 to 65535); an empty value is the default, and any other value set with `tg config` that is not a
port is logged and the default is used. A stopped bridge stays stopped. If a requested port cannot bind, the old listener stays
active and the bridge logs the reason; choose a free port instead.

- **Discovery**: while `discovery` is on the bridge answers a UDP datagram `TGD?` on `discovery_port`
  (47801) with `TGD! <ipv4> <port>\n`, the address and port of its TCP listener. Only requests on the
  Network link's interface and address get a reply. If that address disappears, restart Screen Cast
  on the new link. The PC sends its request to the directed broadcast of each interface and to the
  hotspot address (192.168.4.1) every 250 ms. In `join` mode the goggles' Wi-Fi chip (`sprdwl`) sleeps between frames
  addressed to it and then drops broadcasts (`iw ... set power_save off` does not change that; on
  hardware an idle bridge received nothing for over a minute while unicast still worked). So after
  1 s without an answer the PC sends the request to each address of its networks of up to 1024
  addresses (/22), nearest to its own first, 160 a second; a frame to the goggles' own address
  wakes the chip. That takes up to about 9 s on a /22; `--host=ADDRESS` skips it. A
  `discovery_port` other than 47801 needs `--discover --discovery-port=PORT`. The PC takes only a
  reply whose address is the one it came from, so a responder cannot point it at another host.
- **Raw NV12 is limited**: 720x540 at 30 fps is about 125 Mbit/s, which Wi-Fi 4 does not carry.
  Over the network the bridge refuses `--scale=1` and `--scale=2` with "NV12 over the network
  needs --scale=4" (360x270, about 31 Mbit/s). The H.264 liveview (20 Mbit/s at most) is the default.
- **Security**: the stream has no authentication or encryption: anyone on the network can watch.
  Change the hotspot's default password, or use `join` on a network you trust. The TCP listener is
  bound to the link's address. The UDP discovery socket is bound to every address (a directed
  broadcast reaches no other), but it answers only requests that arrive on the link's interface and
  address; `discovery=0` closes it.
- Host tests: `test/net.test.ts` (discovery and the listener), `test/net_client.test.ts` (the PC
  side), `test/net_ask.test.ts` (reading the Network mod's link with `network status`, against its program); `test/bridge.test.ts` covers `--network` and `--stop`, `host/cli/test/serve.test.ts` the CLI side.

## Wire format

In [bridge/bridge.h](bridge/bridge.h): length-prefixed records with a 4-byte tag. The PC sends
`HELO` (version, a random nonce, its choices), `PING` and `QUIT`; the bridge answers `INFO`
(echoing the nonce, the actual size and rate), then `FRAM` records (with the NV12 format, one frame: Y plane, then interleaved UV, `w*h*3/2` bytes; with the H264 format, `FRAM` is one Annex-B access unit of the liveview stream),
`PONG`, `STAT` (once a second), and `DONE` with the
reason the session ended. Bytes an earlier session left in the endpoints are skipped on both
sides: the bridge waits for a `HELO`, the PC for the `INFO` with its nonce
([web/wire.ts](web/wire.ts), tested in [test/wire.test.ts](test/wire.test.ts)). A later `HELO`
for the same stream (defaults resolved) gets its own `INFO` (a stale one may have been answered
first); one with other choices ends the session. A PC sends `QUIT` only after its `INFO`, and a
`QUIT` followed by a `HELO` in what the bridge has read is the earlier session's
([test/bridge_test.c](test/bridge_test.c)).
