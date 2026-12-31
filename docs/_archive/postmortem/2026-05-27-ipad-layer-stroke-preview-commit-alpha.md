# iPad 图层 stroke preview 与停笔颜色不一致复盘（2026-05-27）

**日期**：2026-05-27  
**状态**：已修复

## 背景

iPad native 图层基础功能上线后，需要支持 active layer opacity 下的实时绘制所见即所得。用户在 Layer3 opacity 50% 时发现：绘制中 preview 像 100%，停笔后才变成 50%。

## 现象

1. 多图层时，active layer opacity 低于 100%，live stroke 未按当前 layer opacity/层级合成。
2. 修正 layer opacity 后，又出现单图层也不一致：preview 看起来正确，停笔写回后颜色明显变暗、变灰，彩色笔触更明显。

## 根因

这是两个独立问题叠加：

1. **preview 合成位置错误**  
   iPad 最初先合成所有持久 layer，再把 `strokeTileStore` 作为最后一层以 `activeStrokeOpacity` 叠上去。这样 preview 绕过了 active layer 的 opacity 和 layer stack 位置。

2. **commit 写回格式错误**  
   iPad `endStroke` 用 premultiplied source-over render pipeline 直接写回 layer tile。  
   但 layer tile 存储语义与 desktop 一样是 straight RGBA；直接用 premultiplied blend 写回会把 RGB 压暗，导致停笔后比 preview 灰暗。

## 修复

1. live stroke preview 改为在遍历 layer stack 时，插入到 active layer 的位置合成。  
2. preview opacity 使用 `activeStrokeOpacity * activeLayer.opacity`。  
3. stroke commit 改为 compute pass：读取 layer tile + stroke tile，使用 straight-alpha source-over 公式输出 straight RGBA，再拷回 layer tile。  
4. 移除旧 render commit pass 遗留的 `tileCommitVertex`。

## 验证

1. 自动化/构建
- `cd apps/ipad-native && xcodebuild test -project SutuPad.xcodeproj -scheme SutuPad -destination 'platform=iOS Simulator,name=iPad Pro 11-inch (M5)'`
- 结果：13 tests passed。

2. 真机
- `.agents/skills/ipad-device-deploy/scripts/deploy_sutupad.sh`
- 结果：build / install / launch 到 `com.sutu.ipad.spike` 成功。

3. 手测确认
- 单图层彩色 stroke：preview 与停笔后颜色一致。
- 低 opacity layer 上绘制：绘制中与停笔后 opacity 一致。

## 经验沉淀

1. Layer tile 的存储格式必须明确：当前 iPad/desktop 都应保持 straight RGBA；只有 display/composite 到 premultiplied target 时才 premultiply。  
2. GPU preview 与 commit 必须共享同一套“active layer 临时结果”语义：先把 stroke 合进 active layer，再按 layer opacity/blend 合成到画面。  
3. 看到“停笔后变暗/变灰”，优先排查 straight alpha 与 premultiplied alpha 是否在写回路径混用。  
4. 图层 opacity 问题不要只看最终合成；必须分别检查 live preview、commit、display 三段路径。
