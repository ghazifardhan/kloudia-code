# Fix TUI Terminal Resize Ghosting

## 1. Task Overview
Memperbaiki bug tampilan TUI Ink saat window terminal di-resize (khususnya di macOS Terminal), di mana box Composer tercetak bertumpuk-tumpuk dan border kanan rusak (`rrrrrr`).

## 2. Changes Made
- [src/tui/start.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/start.tsx): Membungkus `process.stdout` dengan `Proxy` yang mencegat event `"resize"` Ink, menerapkan debounce `120ms`, lalu memanggil `instance.clear()` + `\x1B[2J\x1B[3J\x1B[H` sebelum memicu re-render `<App />`.
- [src/tui/App.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/App.tsx): Menambahkan `subscribeResize`, `resizeKey` pada `<Static key={resizeKey}>` agar seluruh transcript + Banner di-redraw bersih pada lebar terminal baru, serta `width={Math.max(40, terminalWidth - 1)}` pada root `<Box>` untuk menghindari last-column auto-wrap quirk di macOS Terminal.
- [src/tui/components/StatusBar.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/StatusBar.tsx) & [src/tui/components/Banner.tsx](file:///Users/ghazifadil/Documents/Programming/Projects/linkar/kloudia-cli/src/tui/components/Banner.tsx): Menambahkan `wrap="truncate-end"` / `wrap="truncate-middle"` dan `flexShrink` agar layout tetap satu baris rapi saat terminal dipersempit.

## 3. Technical Decisions
- **Penyebab Root**: macOS Terminal me-reflow baris full-width secara langsung saat drag resize (`SIGWINCH` puluhan kali per detik), sehingga `eraseLines(previousLineCount)` bawaan Ink tidak menghapus baris yang sudah ter-wrap dan meninggalkan jejak box bertumpuk.
- **Solusi**: Debounce `resize` (`120ms`) sebelum Ink merender + clear viewport/scrollback + re-key `<Static>` + margin aman `columns - 1`. Hasilnya 0 intermediate ghost frame saat drag dan tepat 1 redraw bersih begitu resize berhenti.

## 4. Verification
- `bunx tsc --noEmit`: 0 error di `index.ts` dan `src/tui/**`.
- `bun run build`: Sukses membangun `dist/index.js` dan meng-compile `bin/kloudia`.
- Stress test PTY pada `node dist/index.js` dengan 15 `SIGWINCH` berturut-turut (`138 -> 76 -> 124 -> 110` cols, interval 20ms):
  - `CLEAR_COUNT: 1`, `COMPOSER_RENDER_COUNT: 1`, tampilan akhir 100% rapi, `EXIT: 0`.
