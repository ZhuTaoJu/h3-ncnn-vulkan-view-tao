h3-ncnn-vulkan/          ← 解压出来的包
├── h3-ncnn-vulkan.exe   ← 可执行文件
├── models/              ← 128GB 起的模型文件
└── h3_gui.py            ← 把脚本丢进这里

node ncnn_vulkan_gui.mjs              # 起服务并自动开浏览器
node ncnn_vulkan_gui.mjs --no-open    # 只起服务，手动访问打印的地址
PORT=9000 ncnn_vulkan_gui.mjs    # 换端口，默认 8420
<img width="832" height="480" alt="h3" src="https://github.com/user-attachments/assets/c55255cb-29e2-44b4-83f8-5825b35c5d6b" />






