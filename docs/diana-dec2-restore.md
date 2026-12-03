# Diana · 2 декабря 2026 · 10 минут на товар

Точка восстановления для установленного воркера Diana. В ней два файла, к которым вернулись после регрессии от 3 декабря:

| Локальный файл | Что восстановлено |
|---|---|
| `odd_live_realtime.py` | Подготовка первых 12 секунд видео перед выходом в эфир и рендер остального показа во время воспроизведения |
| `odd_live_raw_renderer.py` | Один поток GPU между фрагментами, чтобы MuseTalk переиспользовал прогретое состояние |

## Восстановление на Diana

1. В админке останови авторотацию и дождись статуса `Stopped`.
2. Вставь блок целиком в терминал Ubuntu на Diana. Скачанные файлы проверяются по SHA-256 перед установкой. Текущие версии сохраняются в папке с префиксом `diana-before-restore.`.

```bash
(
  set -e
  cd ~/odd-ai-humans/gpu-worker
  stage=$(mktemp -d .diana-restore.XXXXXX)
  trap 'rm -rf "$stage"' EXIT
  base='https://raw.githubusercontent.com/SULT66/OneDealTheDay/efc95cc35f81170988138b6f2c840cb491a7fab1/scripts'
  curl -fsSL --retry 2 --max-time 30 "$base/diana-realtime-tv.py" -o "$stage/odd_live_realtime.py"
  curl -fsSL --retry 2 --max-time 30 "$base/check-diana-live-throughput.py" -o "$stage/odd_live_raw_renderer.py"
  (
    cd "$stage"
    sha256sum -c <<'SUMS'
7fec7e89c8b159d122771b222290851b70a123db3596dafd15181d5daec8e6b2  odd_live_realtime.py
86f4d87bf0412ee755b4f4e612529f187f1cbaf1965273f505a71cec75e0e42c  odd_live_raw_renderer.py
SUMS
  )
  backup=$(mktemp -d diana-before-restore.XXXXXX)
  for file in odd_live_realtime.py odd_live_raw_renderer.py; do
    cp -p "$file" "$backup/$file"
    chmod --reference="$file" "$stage/$file"
  done
  for file in odd_live_realtime.py odd_live_raw_renderer.py; do
    mv "$stage/$file" "$file"
  done
  printf 'DIANA_DEC2_RESTORED · backup %s\n' "$backup"
)
```

3. После строки `DIANA_DEC2_RESTORED` запусти авторотацию. Проверь, что первый товар дошёл до конца десятиминутного слота, затем начался следующий.

Этот способ рассчитан на Diana с уже установленным Live Drop. Конфигурация сервера и админки находятся в основной ветке проекта.
