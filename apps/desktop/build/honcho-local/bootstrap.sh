#!/usr/bin/env bash
set -euo pipefail
umask 077
root=/opt/daxe-honcho
runtime_user=daxe_honcho
pg_port=15482
embed_port=38743
api_port=38742
commit=055d73b580fa0437e1a17cecf3a5c88247ce9209
llama=llama-b7961-bin-ubuntu-x64.tar.gz
model_file=embeddinggemma-300M-Q8_0.gguf
model_sha=b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63

get_artifact() {
  local url=$1 file=$2 sha=${3:-}
  if [[ ! -s "$file" ]]; then
    curl --ipv4 --fail --location --silent --show-error --connect-timeout 15 --max-time 900 --retry 2 --output "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  if [[ -n "$sha" ]]; then
    printf '%s  %s\n' "$sha" "$file" | sha256sum --check --status
  fi
}

as_service() { runuser -u "$runtime_user" -- "$@"; }
pg() { runuser -u postgres -- "$@"; }

provision() {
  [[ $(id -u) == 0 ]]
  [[ $(dpkg --print-architecture) == amd64 ]]
  # shellcheck disable=SC1091
  . /etc/os-release
  [[ $ID == ubuntu && $VERSION_CODENAME == noble ]]
  install -d -m 755 "$root"
  exec 9>"$root/setup.lock"
  flock 9
  if [[ -e "$root/installed" ]]; then return; fi

  cat >"$root/ubuntu.list" <<'EOF'
deb https://archive.ubuntu.com/ubuntu noble main universe
deb https://archive.ubuntu.com/ubuntu noble-updates main universe
deb https://security.ubuntu.com/ubuntu noble-security main universe
EOF
  apt_options=(-o "Dir::Etc::sourcelist=$root/ubuntu.list" -o Dir::Etc::sourceparts=- -o Acquire::ForceIPv4=true -o Acquire::Retries=2)
  export DEBIAN_FRONTEND=noninteractive
  if ! command -v pg_ctlcluster >/dev/null || [[ $(dpkg-query -W -f='${db:Status-Status}' python3-venv 2>/dev/null || true) != installed ]] ||
      [[ $(dpkg-query -W -f='${db:Status-Status}' postgresql-16-pgvector 2>/dev/null || true) != installed ]] ||
      ! dpkg -s libgomp1 >/dev/null 2>&1; then
    apt-get "${apt_options[@]}" update
    apt-get "${apt_options[@]}" install -y postgresql-16 postgresql-16-pgvector python3-venv curl ca-certificates libgomp1
  fi
  if ! id "$runtime_user" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$root/service" --shell /usr/sbin/nologin "$runtime_user"
  fi
  install -d -m 750 -o "$runtime_user" -g "$runtime_user" "$root/service" "$root/service/source"
  get_artifact "https://codeload.github.com/plastic-labs/honcho/tar.gz/$commit" "$root/honcho-source.tar.gz"
  tar -xzf "$root/honcho-source.tar.gz" --strip-components=1 -C "$root/service/source"
  get_artifact "https://github.com/ggml-org/llama.cpp/releases/download/b7961/$llama" "$root/$llama" 8f93c29e919d547dabb3b1df76e42a49349a3cbe52f2f24ce674f28f275e08e2
  install -d -m 755 "$root/llama"
  tar -xzf "$root/$llama" --strip-components=1 -C "$root/llama"
  get_artifact "https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF/resolve/main/$model_file" "$root/service/$model_file" "$model_sha"
  chown -R "$runtime_user:$runtime_user" "$root/service"
  # Keep both tokenizer vocabularies available on the first read or write.
  tokenizer_dir="$root/service/tiktoken"
  install -d -m 750 -o "$runtime_user" -g "$runtime_user" "$tokenizer_dir"
  get_artifact "https://openaipublic.blob.core.windows.net/encodings/cl100k_base.tiktoken" "$tokenizer_dir/9b5ad71b2ce5302211f9c61530b329a4922fc6a4" 223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7
  get_artifact "https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken" "$tokenizer_dir/fb374d419588a4632f3f557e76b4b70aebbca790" 446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d
  chown "$runtime_user:$runtime_user" "$tokenizer_dir"/*
  if [[ -f "$root/python-runtime/.daxe-runtime-ready" && -x "$root/python-runtime/usr/local/bin/python3.13" ]]; then
    # Existing local migration can stage its pinned Python environment before switching services.
    cat >"$root/exec-python" <<'EOF'
#!/usr/bin/env bash
prefix=/opt/daxe-honcho/python-runtime
export PYTHONHOME="$prefix/usr/local"
export PYTHONPATH="$prefix/app/.venv/lib/python3.13/site-packages"
exec "$prefix/usr/local/bin/python3.13" "$@"
EOF
  else
    uv="$root/uv"
    if [[ ! -x "$uv" ]]; then
      uv="$root/service/tools/bin/uv"
      if [[ ! -x "$uv" ]]; then
        as_service env HOME="$root/service" python3 -m venv "$root/service/tools"
        as_service env HOME="$root/service" "$root/service/tools/bin/python" -m pip install --disable-pip-version-check 'uv==0.9.24'
      fi
    fi
    (cd "$root/service/source"; as_service env HOME="$root/service" UV_LINK_MODE=copy "$uv" sync --frozen --no-group dev --python /usr/bin/python3)
    cat >"$root/exec-python" <<'EOF'
#!/usr/bin/env bash
exec /opt/daxe-honcho/service/source/.venv/bin/python "$@"
EOF
  fi
  chmod 755 "$root/exec-python"
  if ! pg_lsclusters --no-header | awk '$1=="16" && $2=="daxehoncho" {found=1} END{exit !found}'; then
    pg_createcluster 16 daxehoncho --port "$pg_port" --start-conf manual
  fi
  pg_ctlcluster 16 daxehoncho status >/dev/null || pg_ctlcluster 16 daxehoncho start
  if ! pg psql -p "$pg_port" -tAc "SELECT 1 FROM pg_roles WHERE rolname='daxe_honcho'" | grep -qx 1; then
    pg createuser -p "$pg_port" "$runtime_user"
  fi
  if ! pg psql -p "$pg_port" -tAc "SELECT 1 FROM pg_database WHERE datname='daxe_honcho'" | grep -qx 1; then
    pg createdb -p "$pg_port" -O "$runtime_user" daxe_honcho
  fi
  pg psql -p "$pg_port" -d daxe_honcho -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS btree_gin;'
  if [[ ! -e "$root/service/source/.env" ]]; then
    jwt=$(python3 -c 'import secrets; print(secrets.token_hex(48))')
    cat >"$root/service/source/.env" <<EOF
AUTH_USE_AUTH=true
AUTH_JWT_SECRET=$jwt
DB_CONNECTION_URI=postgresql+psycopg://daxe_honcho@/daxe_honcho?host=/var/run/postgresql&port=$pg_port
CACHE_ENABLED=false
DERIVER_ENABLED=false
LLM_OPENAI_API_KEY=local-embedding-only
LLM_OPENAI_BASE_URL=http://127.0.0.1:$embed_port/v1
EMBEDDING_MODEL_CONFIG__TRANSPORT=openai
EMBEDDING_MODEL_CONFIG__MODEL=embeddinggemma
EMBEDDING_MODEL_CONFIG__DIMENSIONS_MODE=never
EMBEDDING_MODEL_CONFIG__OVERRIDES__API_KEY=local-embedding-only
EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=http://127.0.0.1:$embed_port/v1
EMBEDDING_VECTOR_DIMENSIONS=768
EOF
    chown "$runtime_user:$runtime_user" "$root/service/source/.env"
  fi
  cat >/etc/systemd/system/daxe-honcho-embedding.service <<EOF
[Unit]
Description=Daxe local memory embeddings
[Service]
User=$runtime_user
Environment=LD_LIBRARY_PATH=$root/llama
ExecStart=$root/llama/llama-server --host 127.0.0.1 --port $embed_port --model $root/service/$model_file --alias embeddinggemma --embedding --pooling mean --threads 4 --n-gpu-layers 0
Restart=on-failure
RestartSec=2
EOF
  cat >/etc/systemd/system/daxe-honcho.service <<EOF
[Unit]
Description=Daxe Honcho memory API
Requires=postgresql@16-daxehoncho.service daxe-honcho-embedding.service
After=postgresql@16-daxehoncho.service daxe-honcho-embedding.service
[Service]
User=$runtime_user
WorkingDirectory=$root/service/source
Environment=HOME=$root/service
Environment=TIKTOKEN_CACHE_DIR=$root/service/tiktoken
ExecStart=$root/exec-python -m uvicorn src.main:app --host 127.0.0.1 --port $api_port
Restart=on-failure
RestartSec=3
EOF
  systemctl daemon-reload
  if [[ ${1:-} != prepare ]]; then
    (cd "$root/service/source"; as_service "$root/exec-python" -m alembic upgrade head)
  fi
  touch "$root/installed"
}

start() {
  systemctl start daxe-honcho.service
  for ((attempt = 0; attempt < 80; attempt++)); do
    if curl -fs --max-time 1 "http://127.0.0.1:$embed_port/health" >/dev/null &&
       curl -fs --max-time 1 "http://127.0.0.1:$api_port/health" >/dev/null; then return; fi
    sleep 0.5
  done
  echo 'Daxe Honcho did not become ready in time.' >&2
  return 1
}

case "${1:-start}" in
  provision)
    provision "${2:-}"
    if [[ ${2:-} != prepare ]]; then start; fi ;;
  start)
    [[ -f "$root/installed" ]]
    start
    ;;
  token)
    [[ -f "$root/installed" ]]
    cd "$root/service/source"
    as_service "$root/exec-python" scripts/generate_jwt.py --admin --print-only
    ;;
  *) exit 2 ;;
esac
