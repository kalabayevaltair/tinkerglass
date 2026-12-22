# tinkerglass

Mods for the DJI Goggles 3: the `tg` command installs, configures and runs them over USB, and serves the web app.
This package carries everything of its version (the device bundle and the web app); it needs only
[Node.js](https://nodejs.org) 24 or newer, and `adb` for the goggles.

```sh
npm i -g tinkerglass        # puts `tg` on PATH (or run it once: npx tinkerglass <command>)
tg doctor                   # checks this computer's tools and the goggles
tg adb                      # turns on ADB over USB (the goggles on, plugged in)
tg install                  # installs this version with its default mods
tg web                      # the web app of this version on http://localhost:5199/app/
```

Update with `npm i -g tinkerglass@latest`. `tg --help` lists the commands.

Experimental software, early and not made or supported by DJI. Use it at your own risk.
Source, documentation and issues: https://github.com/tinkerglass-org/tinkerglass
