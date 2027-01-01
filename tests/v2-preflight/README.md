# v2.3 开工前验证

在仓库根目录用 PowerShell 7 执行。只测隔离样本，勿对原始作品执行覆盖保存。每轮使用新目录。原始数据在本机的 [preflight-01](../../artifacts/v2/windows/6d066be4/preflight-01/) 中，未纳入 Git。结果与适用范围见[架构文档第 9.4 节](../../docs/plans/v2-architecture/sutu-desktop-architecture-v2.3.md)。

## 环境

本轮使用 Windows、Python 3.14、Rust release、RTX 5090，代码基线 `6d066be4`。以下命令中的 `$out` 和 `$py` 在各节共用。不要并发运行性能测量。

```powershell
$out = "artifacts/v2/windows/$(git rev-parse --short HEAD)/trial-$(Get-Date -Format yyyyMMddHHmmss)"
New-Item -ItemType Directory -Path $out
python -m venv "$out/env"
$py = "$out/env/Scripts/python.exe"
& $py -m pip install --only-binary=:all: wgpu==0.33.0 psd-tools==1.29.0 numpy==2.6.0 psutil==7.2.2 Pillow==13.0.0
```

## P1 输入与合成

```powershell
pnpm verify:v2
# Run these two commands only if a native capture already exists.
$trace = "$env:APPDATA/com.sutu/debug/tablet-input-trace.ndjson"
node scripts/debug/analyze-tablet-trace.mjs --file $trace --tail 12000
node scripts/debug/analyze-tablet-pipeline-lag.mjs --file $trace
```

在 Visual Studio x64 开发者命令环境中运行以下命令。只创建无窗口合成树，中间层用普通表面代替。不要将结果当作窗口延迟与白点证据。

```powershell
cl.exe /nologo /EHsc /std:c++17 /W4 tests/v2-preflight/composition.cpp /Fo:$out/composition.obj /Fe:$out/composition.exe
& "$out/composition.exe"
```

## P2 GPU

```powershell
& $py tests/v2-preflight/gpu.py rgba16float
& $py tests/v2-preflight/gpu.py rgba32float
& $py tests/v2-preflight/gpu.py local
pnpm exec playwright test -c playwright.gpu-stress.config.ts --output "$out/pw" --reporter=line
```

每个精度单独运行。两张 15000² 纹理的理论占用分别合计约 3.35 / 6.71 GiB，另需系统与验证开销。local 模式使用一张 16F 文档和两张 5632² 的 32F 暂存纹理，测量包含发布写回。使用独立 D3D12 GPU。原型有意保留精度断言，未通过时仍先打印计时和最大误差。简化笔尖与相邻采样只验证计算与量化风险。回读在对照检查中进行，计时环内仅等待 GPU 完成。浏览器用例另测当前应用。

## P3 无头提交

```powershell
rustc --edition 2021 --test tests/v2-preflight/sequencer.rs -o "$out/p3.exe"
& "$out/p3.exe"
```

使用单像素、固定半透明混合的独立模型。历史以像素序列表示。提交、撤销、重做、取消、旧设备、文档重开、保存排队和请求去重只在模型的生命周期内验证。未对生产实现作出等价承诺。

## P4 原生工作区

```powershell
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib workspace::
$start = Get-Date
cargo run --locked --manifest-path src-tauri/Cargo.toml --release --bin sutu_workspace_benchmark -- --output "$out/workspace.json"
$fixtures = @(Get-ChildItem "$env:TEMP/sutu-workspace-benchmarks" -Filter "metadata_only_layout_*.sutu" | Where-Object LastWriteTime -ge $start)
if ($fixtures.Count -ne 1) { throw "Expected one fresh benchmark fixture" }
& $py tests/v2-preflight/storage.py $fixtures[0].FullName "$out/fault"
```

仅对基准库的备份注入 SQLite 故障。用最大页数模拟容量不足，子进程直接退出模拟提交前中断。验证数据库内容、完整性和外键。应用层保存回执、跨进程会话与真实断电需要单独验证。

## P5 PSD 读写对照

```powershell
cargo test --locked --release --manifest-path crates/sutu-core-formats/Cargo.toml --lib
cargo build --locked --release --manifest-path crates/sutu-core-formats/Cargo.toml --example psd_preflight
$base = "crates/sutu-core-formats/target/release/examples/psd_preflight.exe"
& $py tests/v2-preflight/psd.py "$out/psd-warm" 20 $base
& $base "$out/psd-warm/sparse.psd" "$out/edit-current" 21 --edit-sparse | Tee-Object -FilePath "$out/edit-current.csv"
& $py tests/v2-preflight/check_edit.py $out current
```

`bounds_experiment.py` 只用于首轮旧版对照，当前源码已包含局部图层处理。解码仍可能展开整个画布后再裁剪。脚本同批比较三个固定随机样本和仓库图标，原件不变。在 JSON 中检查 `structure_equal`、`before/after`、`composite_diff_bbox` 和 `layer_pixels_different`，其中 null 的图层差异表示结构不同而无法逐层配对。测量正常结束不代表保真通过。当前路径保存包含临时文件同步与替换，脚本另测重新打开文件后的额外同步。

每组首轮单列，其后 20 次按最近秩取第 10、19 个有序值为 P50、P95。打开计时包含文件读取和格式解析。保存计时从构造好的文档进入路径 API 起，写文件返回后停止，额外同步单列。编辑样本在计时外同步修改顶层和合成图。首轮没有清空系统文件缓存。进程峰值为观察到的工作集峰值。未测 UI 首帧、当前应用导出准备、保存时手感或 Photoshop 重开。
