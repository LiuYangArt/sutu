## 注意

这是一个纯vibe-coding的实验性项目。

# Sutu (速涂)

- 个人用绘画软件，支持 Wacom 压感输入，基于 Tauri + React + Rust 构建。当前 Release 仅提供 Windows 安装包。
- mac下可以正常使用，目前没有apple developer付费账号因此没有打mac包。
- 数位板输入链路采用平台原生后端优先（Windows: WinTab），并保留 PointerEvent 作为通用回退。
- 使用gpu compute shader笔刷，对显卡/显存有一定要求。复杂笔刷性能比ps要好。
- 目标是做一个接近ps绘画体验的轻量级项目。
- 支持ps的abr笔刷文件导入，支持绝大部分经典笔刷属性。部分参数效果可能未完全对齐。
- 支持ps的pat纹理格式导入
- 支持基础的psd读写
- 支持ps所有图层混合模式，效果一致
- 支持部分ps工具（选区/lasso/渐变填充/自由变换等）
- blender 连接插件， 可快速发送blender画面到本软件图层。 https://github.com/LiuYangArt/sutu-blender-bridge
- 支持本地/网页版本

## 网页版
[https://sutupaint.com/](https://sutupaint.com/)
注意网页版在windows下需要使用windows ink才能正确支持压感（wacom驱动中设置）。

## 开发

- 开发脚本在dev\ 下。 windows运行 dev.bat， mac运行 dev.command
- 打包用publish-release脚本，通过github action发布release包到 https://github.com/LiuYangArt/sutu-releases
- release note由github action+ai， 根据最近git commit信息以及最近完成的issue自动生成
- github action会定时扫描issues，自动排列优先级
