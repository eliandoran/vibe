{
  description = "vibe — a web chat that drives Claude Code against a repository";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAllSystems (pkgs: rec {
        default = vibe;

        vibe = pkgs.buildNpmPackage {
          pname = "vibe";
          version = "0.1.0";

          src = self;

          npmDepsHash = "sha256-lADSQgzeg7JP+dF0Scie8QBzSoITNWpRCkglGeiLbVc=";

          # `npm run build` (the default buildPhase) produces client/dist.
          # The server is run from TypeScript sources via tsx, so there is no
          # separate server build step and nothing for `npm install` to do.
          dontNpmInstall = true;

          nativeBuildInputs = [ pkgs.makeWrapper ];

          installPhase = ''
            runHook preInstall

            npm prune --omit=dev

            mkdir -p $out/lib/vibe/client
            cp -r server shared node_modules package.json $out/lib/vibe/
            cp -r client/dist $out/lib/vibe/client/dist

            # The wrapper mirrors `npm start` (tsx server/index.ts). The data
            # dir must default to somewhere writable, since the in-tree
            # default would land in the read-only Nix store.
            makeWrapper ${pkgs.lib.getExe pkgs.nodejs} $out/bin/vibe \
              --add-flags "$out/lib/vibe/node_modules/tsx/dist/cli.mjs" \
              --add-flags "$out/lib/vibe/server/index.ts" \
              --run 'export VIBE_DATA_DIR="''${VIBE_DATA_DIR:-''${XDG_DATA_HOME:-$HOME/.local/share}/vibe}"'

            runHook postInstall
          '';

          meta = {
            description = "Web chat that drives Claude Code against a repository";
            mainProgram = "vibe";
          };
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.nodejs ];
        };
      });
    };
}
