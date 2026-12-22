{
  description = "tinkerglass development environment and builds";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  inputs.nixpkgs-darwin.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";

  outputs =
    { self, nixpkgs, nixpkgs-darwin }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forEachSystem = nixpkgs.lib.genAttrs systems;
      makePkgs = system: import (if system == "x86_64-darwin" then nixpkgs-darwin else nixpkgs) {
        inherit system;
        config = {
          allowUnfree = true;
          android_sdk.accept_license = true;
        };
      };
      hasNdk = system: system != "aarch64-linux";
      ndk = pkgs: (pkgs.androidenv.composeAndroidPackages {
        includeNDK = true;
        ndkVersion = "27.1.12297006";
      }).ndk-bundle;
      ndkPath = pkgs: "${ndk pkgs}/libexec/android-sdk/ndk-bundle";
    in
    {
      devShells = forEachSystem (
        system:
        let
          pkgs = makePkgs system;
          python = pkgs.python3.withPackages (ps: [
            pkgs.nanopb."python-module"
            ps.grpcio-tools
          ]);
        in
        {
          default = pkgs.mkShell ({
            packages = with pkgs; [
              nodejs_24
              pnpm_12
              android-tools
              gh
              git
              pkg-config
              python
            ];
            TG_PYTHON = "${python}/bin/python3";
            pnpm_config_pm_on_fail = "ignore";
            shellHook = ''
              echo "tinkerglass: pnpm install; pnpm tg doctor"
            '';
          } // pkgs.lib.optionalAttrs (hasNdk system) {
            ANDROID_NDK_HOME = ndkPath pkgs;
          });
        }
      );

      packages = forEachSystem (
        system:
        if !hasNdk system then { } else
        let
          pkgs = makePkgs system;
          version = (builtins.fromJSON (builtins.readFile ./package.json)).version;
          pnpmDeps = pkgs.fetchPnpmDeps {
            pname = "tinkerglass";
            inherit version;
            src = self;
            fetcherVersion = 5;
            hash = "sha256-ZwxIkuDzEpsVhBIO7X1chiVh46AQzFgIqXyPivjGjmM=";
          };
          common = {
            inherit version pnpmDeps;
            src = self;
            nativeBuildInputs = [ pkgs.nodejs_24 pkgs.pnpm_12 pkgs.pnpmConfigHook ];
            ANDROID_NDK_HOME = ndkPath pkgs;
          };
          bundle = pkgs.stdenvNoCC.mkDerivation (common // {
            pname = "tinkerglass-bundle";
            buildPhase = ''
              runHook preBuild
              pnpm tg dev build --core-only
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              mkdir -p "$out"
              cp out/tinkerglass-*.zip "$out/"
              runHook postInstall
            '';
          });
          site = pkgs.stdenvNoCC.mkDerivation (common // {
            pname = "tinkerglass-site";
            buildPhase = ''
              runHook preBuild
              cp ${bundle}/tinkerglass-${version}.zip bundle.zip
              chmod u+w bundle.zip
              pnpm tg web --build --bundle=bundle.zip
              runHook postBuild
            '';
            installPhase = ''
              runHook preInstall
              cp -r host/web/build "$out"
              runHook postInstall
            '';
          });
        in
        {
          default = bundle;
          inherit bundle site;
        }
      );
    };
}
