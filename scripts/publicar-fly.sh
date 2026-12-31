#!/usr/bin/env bash
# Publica no Fly.io e confere se o sistema responde. Se algo falhar, volta para a versão anterior.
# Usado por .github/workflows/main.yml. O Fly.io não volta sozinho: temos uma única máquina, com disco,
# e ela é atualizada no lugar. Se a versão nova não ligar, ficaria fora do ar.
set -uo pipefail

APP=$(sed -n 's/^app *= *"\([^"]*\)".*/\1/p' fly.toml)
SAUDE="https://${APP}.fly.dev/api/health"
CONFIG_ANTERIOR="$(mktemp -d)/fly.toml"

situacao() {
  echo "$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "situacao=$1" >> "$GITHUB_OUTPUT"; fi
}
# A máquina desliga sozinha sem acessos; as tentativas dão tempo de ela ligar.
responde() {
  curl -fsS --max-time 20 --retry 10 --retry-delay 5 --retry-all-errors "$SAUDE" | grep -q '"ok":true'
}
imagem_no_ar() {
  flyctl image show --app "$APP" --json | jq -r '.[0] | select(.Digest != "") | "\(.Registry)/\(.Repository)@\(.Digest)"'
}

# 1) Guarda a versão atual e acorda a máquina: o Fly só testa a versão nova se ela estiver ligada.
if ! ANTERIOR=$(imagem_no_ar) || [ -z "$ANTERIOR" ]; then
  situacao "Não foi possível identificar a versão que está no ar (acesso ao Fly.io?). Nada foi publicado."
  exit 1
fi
echo "Versão no ar: $ANTERIOR"
flyctl config save --app "$APP" --config "$CONFIG_ANTERIOR" --yes || cp fly.toml "$CONFIG_ANTERIOR"
responde || echo "::warning::O sistema já não respondia antes desta publicação."

# 2) Publica e confere pelo endereço público.
if timeout 20m flyctl deploy --remote-only && responde; then
  situacao "Publicado: https://${APP}.fly.dev"
  exit 0
fi

# 3) Falhou: volta, a não ser que a versão anterior nem tenha sido trocada.
echo "::error::A publicação falhou. Conferindo a versão que ficou no ar."
if [ "$(imagem_no_ar)" = "$ANTERIOR" ] && responde; then
  situacao "A publicação falhou antes de trocar a versão. A versão anterior continua no ar."
elif timeout 10m flyctl deploy --app "$APP" --config "$CONFIG_ANTERIOR" --image "$ANTERIOR" --rollback --yes && responde; then
  situacao "A versão nova falhou e a anterior foi recolocada no ar."
else
  situacao "ATENÇÃO: a versão nova falhou e a volta automática também. O sistema pode estar fora do ar. Veja docs/PUBLICAR-FLY.md, seção Voltar atrás."
fi
exit 1
