# NFS Garage

极品飞车集结（NFS Mobile）车辆资源本地预览与改装工具：在浏览器里实时预览车辆与套件、轮毂、材质和动画，保存配装，并导出到 Blender（带 LOD 与骨骼动画）。

> **重要说明**
> - 本仓库只包含工具源码，**不包含任何游戏模型、贴图、动画等资源文件**，使用前需要自备已解包好的资源目录。
> - 本项目仅供学习与交流使用，与游戏官方无关；请勿用于商业用途，也不要分发游戏原始资源。
> - 请支持正版游戏。

## 资源目录格式

工具默认扫描 `NFS_Garage` 的上一级目录，资源目录结构大致如下：

```
NFS_M/
├─ Common/                    # 通用资源：轮组、尾翼、车牌、材质、骨架等
├─ <车名A>/
│  ├─ FullStock/              # 原厂部件 .gltf / .bin / .props.txt（必需）
│  ├─ Tuning/                 # 改装套件（可选）
│  │  ├─ FrontKit/
│  │  ├─ RearKit/
│  │  └─ Spoiler/
│  ├─ Animation/              # *.psa 动画（可选）
│  ├─ Materials/
│  └─ Textures/
├─ <车名B>/
│  ├─ 1001/                   # 套件号文件夹：Base / FrontKit / RearKit 等（可选）
│  └─ FullStock/
└─ NFS_Garage/                # 本工具
```

- 每个车目录需要包含 `FullStock/*.gltf`，或 `车目录/<子目录>/FullStock/*.gltf`；部件由 glTF + bin 组成，配套 `.props.txt`、`.mat` 与贴图。
- 可选套件目录：`Tuning/<槽位>/*.gltf`、`Tuning/<套件号>/*.gltf` 或 `<套件号>/FullStock/*.gltf`。
- 通用轮组 / 尾翼 / 车牌 / 材质等放在与车目录同级的 `Common/` 下。
- 新增车辆后点击界面顶部「刷新车库」即可识别，或重启服务。

## 核心功能

- **实时 3D 预览**：读取 `.props.txt` 材质参数与多套 UV，支持 ARM（AO / 粗糙度 / 金属度）、自发光遮罩、玻璃分区着色与透明度、碳纤维和车漆。
- **外观改装**：车身 / 宽体、前包围、后包围、引擎盖、尾翼、内饰等套件切换；车漆取色；通用尾翼（按后包围 `Spoiler` 安装位）；前 / 后车牌独立安装，并可为车牌模型切换 `Common/License/Textures` 下的贴图变体。
- **玻璃颜色**：按 `TEX_Glass_Mask` 通道分区域着色——车头玻璃只作用于 G 通道（车头灯罩玻璃），车尾玻璃只作用于 B 通道（车尾灯罩玻璃），车窗 / 全车玻璃作用于 R 通道与未遮罩玻璃区域（前后挡风、侧窗、玻璃边框等），互不影响；改色只替换对应遮罩区域的着色，保留原透明度贴图，「恢复默认」还原原厂着色。`TEX_Glass_ForDecal_Mask` 属于贴花投影的辅助遮罩，会被单独识别记录，不会误当作玻璃着色/透明度遮罩。
- **轮毂与轮胎**：原厂 / 套件 / 通用轮毂、轮胎、刹车；真实规格调节（轮毂直径 15–26″、胎宽 205–395 mm、扁平比 15–65%，前后可独立）；胎圈自动重映射保持贴合；刹车缩放；宽体套件自动跟随轮距；轮毂与刹车独立横向偏移；前 / 后独立避震高度与自动落地姿态。
- **动画预览与修正**：播放车辆自带 PSA 动画；逐动画翻转 / 对调旋转轴并即时预览，修正结果会保存并带入 Blender 导出。
- **配装存档**：按车辆保存 / 载入配装，支持导出 / 导入 JSON。
- **导出 Blender**：生成 `.blend`，包含材质贴图（打包进文件）、完整骨架与动画、轮组与配件、灯光与相机，以及 LOD0 和自动生成的 LOD1–4。原始资源只有 LOD0，LOD1+ 由减面生成，与游戏内 LOD 无关。

## 快速开始

### 方式一：下载开箱即用版（Windows，推荐）

在 Releases 中下载 `NFS_Garage-v*-win64-portable.zip`，解压后直接双击 `NFS Garage.exe`：

- **不需要安装 Python 或任何依赖**，Pillow / 页面资源 / 导入脚本已打包进程序。
- **首次启动会弹窗询问资源目录**（选择包含 `Common` 文件夹与各车辆文件夹的资源根目录），选择后自动保存到程序同目录的 `workspace.txt`，下次启动不再询问。
- 启动后自动打开浏览器；关闭命令行窗口（或按 `Ctrl+C`）即可停止服务。
- 需要重新选择资源目录时：删除同目录的 `workspace.txt` 后重启，或运行 `"NFS Garage.exe" --pick-workspace`。
- 导出 Blender 工程仍需本机安装 Blender 4.2+（推荐 5.0），预览与配装不依赖 Blender。

### 方式二：从源码运行

环境：Python 3.10+（`pip install -r requirements.txt`）、Blender 4.2+（推荐 5.0）、Chrome / Edge。前端依赖已内置于 `app/vendor`，可离线使用。

- Windows：双击 `启动 NFS Garage.bat`（或 `Start_NFS_Garage.bat`）。
- 命令行：`python server.py`，浏览器打开 `http://127.0.0.1:47800/`。
- 重新打包 Windows 便携版：`pip install pyinstaller` 后运行 `build_release.bat`，产物在 `dist/NFS Garage.exe`。

资源目录设置（优先级从高到低）：

1. 命令行：`python server.py --workspace "D:\path\to\NFS_M"`
2. 环境变量：`NFS_WORKSPACE`
3. 工具目录下的 `workspace.txt`（源码默认 `..`；便携版首次启动时弹窗选择并写入）
4. 默认：`NFS_Garage` 的上一级目录

Blender 不在默认安装位置时，可加 `--blender "C:\...\blender.exe"` 或设置环境变量 `NFS_BLENDER`。整个 `NFS_Garage` 文件夹可直接复制分发：配装、导出与缓存都在工具目录内，不依赖固定绝对路径。

## 工具目录

```
NFS_Garage/
├─ server.py               本地 HTTP 服务与导出任务
├─ scanner.py              车辆 / 套件 / 轮组 / 动画 / 材质清单扫描
├─ materials.py            材质参数解析与贴图转换 / 烘焙
├─ blender/import_car.py   Blender 导入脚本（材质、轮组、LOD、动画）
├─ app/                    前端页面与内置 Three.js
├─ workspace.txt           资源目录配置（默认 ..；便携版首次启动生成）
├─ build_release.bat       一键打包 Windows 开箱即用版（PyInstaller）
└─ requirements.txt
```

## 说明

- 资源中的车漆颜色由游戏运行时指定，工具为每台车提供了可修改的默认展示色。
- 原始资源未提供 LOD1+ 网格，导出的 LOD1–4 为自动减面结果。
- 本项目仅供学习交流使用，请支持正版游戏。
