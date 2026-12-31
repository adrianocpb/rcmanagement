#!/usr/bin/env bash
# Liga a imagem Docker como em produção, com banco vazio, e confere o essencial.
# Uso: bash scripts/testar-imagem.sh <imagem>
set -euo pipefail

IMAGEM=${1:?informe o nome da imagem}
NOME="rcm-teste-$$"
PORTA=${PORTA:-18080}
URL="http://127.0.0.1:$PORTA"
EMAIL="admin-teste@example.com"
SENHA="teste-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')" # descartável, sorteada a cada execução

limpar() {
  docker rm -f "$NOME" >/dev/null 2>&1 || true
  docker volume rm -f "$NOME" "$NOME-vazio" >/dev/null 2>&1 || true
}
trap limpar EXIT
falhar() {
  echo "FALHOU: $1"
  docker logs "$NOME" 2>&1 | tail -30 || true
  exit 1
}
# Mesmas opções do [env] de fly.toml.
ligar() { # <volume> [opções do docker run]
  local volume=$1
  shift
  docker rm -f "$NOME" >/dev/null 2>&1 || true
  docker run -d --name "$NOME" -p "127.0.0.1:$PORTA:8080" -v "$volume:/data" \
    -e PORT=8080 -e NODE_ENV=production -e DB_PATH=/data/app.db -e UPLOADS_DIR=/data/uploads \
    -e COOKIE_SECURE=true -e TRUST_PROXY=true "$@" "$IMAGEM" >/dev/null
}
esperar_saude() {
  for _ in $(seq 30); do
    if curl -fsS --max-time 3 "$URL/api/health" 2>/dev/null | grep -q '"ok":true'; then return 0; fi
    sleep 1
  done
  falhar "/api/health não respondeu em 30 segundos ($1)"
}
codigo() { curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$@"; }
entrar() { # <senha>
  codigo -X POST "$URL/api/auth/login" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$EMAIL\",\"password\":\"$1\"}"
}

# 1) Sem ADMIN_PASSWORD e com banco vazio, o sistema tem de se recusar a subir.
ligar "$NOME-vazio"
SAIDA=$(timeout 30 docker wait "$NOME") || falhar "subiu com banco vazio e sem ADMIN_PASSWORD"
[ "$SAIDA" != 0 ] || falhar "terminou sem indicar erro ao faltar ADMIN_PASSWORD"
docker logs "$NOME" 2>&1 | grep -q 'Defina ADMIN_PASSWORD' || falhar "parou por outro motivo que não ADMIN_PASSWORD"
echo "ok: banco vazio sem ADMIN_PASSWORD não sobe"

# 2) Com a senha de teste, sobe e responde.
ligar "$NOME" -e "ADMIN_EMAIL=$EMAIL" -e "ADMIN_PASSWORD=$SENHA"
esperar_saude "banco vazio"
echo "ok: /api/health responde"

[ "$(entrar "$SENHA")" = 200 ] || falhar "login com a senha certa não funcionou"
[ "$(entrar "errada")" = 401 ] || falhar "login com a senha errada não foi recusado"
echo "ok: login"

[ "$(codigo "$URL/")" = 200 ] || falhar "a página inicial não abriu"
echo "ok: página inicial"

STATUS=$(codigo -X POST "$URL/mcp" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
[ "$STATUS" = 401 ] || falhar "/mcp sem token respondeu $STATUS em vez de 401"
echo "ok: /mcp recusa chamada sem token"

# 3) Com o banco já criado, religar não exige mais ADMIN_PASSWORD.
ligar "$NOME"
esperar_saude "banco existente"
[ "$(entrar "$SENHA")" = 200 ] || falhar "o banco não sobreviveu ao religar"
echo "ok: religa com o banco existente"
