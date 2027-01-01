// Headless feasibility probe. Never creates a window or attaches to a desktop target.
#include <windows.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <cstdio>
#pragma comment(lib,"dcomp.lib")
#pragma comment(lib,"d3d11.lib")
#pragma comment(lib,"dxgi.lib")
#pragma comment(lib,"ole32.lib")
using Microsoft::WRL::ComPtr;

#define CHECK(x) do { HRESULT status = (x); if (FAILED(status)) { \
    std::fprintf(stderr, "line %d: %s failed 0x%08lx\n", __LINE__, #x, status); return 1; \
} } while (false)

int probe() {
    ComPtr<IDXGIFactory6> factory;
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<ID3D11Device> device;
    ComPtr<IDXGIDevice> dxgi;
    ComPtr<IDCompositionDevice> composition;
    CHECK(CreateDXGIFactory1(IID_PPV_ARGS(&factory)));
    CHECK(factory->EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                             IID_PPV_ARGS(&adapter)));
    DXGI_ADAPTER_DESC1 info{};
    CHECK(adapter->GetDesc1(&info));
    if (info.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) return 2;
    std::printf("adapter=%ls\n", info.Description);
    CHECK(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
          D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr));
    CHECK(device.As(&dxgi));
    CHECK(DCompositionCreateDevice(dxgi.Get(), IID_PPV_ARGS(&composition)));
    ComPtr<IDCompositionVisual> root;
    CHECK(composition->CreateVisual(&root));
    ComPtr<IDCompositionVisual> layers[3];
    ComPtr<IDXGISwapChain1> chains[3];
    for(int i=0;i<3;++i) {
        CHECK(composition->CreateVisual(&layers[i]));
        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Width=1024;
        desc.Height=768;
        desc.Format=i==0 ? DXGI_FORMAT_R16G16B16A16_FLOAT : DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count=1;
        desc.BufferUsage=DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount=2;
        desc.Scaling=DXGI_SCALING_STRETCH;
        desc.SwapEffect=DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        desc.AlphaMode=DXGI_ALPHA_MODE_PREMULTIPLIED;
        CHECK(factory->CreateSwapChainForComposition(device.Get(), &desc, nullptr, &chains[i]));
        if (i==0) {
            ComPtr<IDXGISwapChain3> color;
            CHECK(chains[i].As(&color));
            UINT support=0;
            const auto mode=DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709;
            CHECK(color->CheckColorSpaceSupport(mode,&support));
            std::printf("scRGB support flags=%u\n",support);
            if (support & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT)
                CHECK(color->SetColorSpace1(mode));
        }
        CHECK(layers[i]->SetContent(chains[i].Get()));
        CHECK(root->AddVisual(layers[i].Get(),TRUE,i?layers[i-1].Get():nullptr));
    }
    CHECK(composition->Commit());
    CHECK(composition->WaitForCommitCompletion());
    std::puts("PASS unbound visual tree: FP16 canvas, dummy BGRA middle plane, BGRA overlay");
    std::puts("No HWND, WebView2, real pen or display presentation was tested.");
    return 0;
}
int main() {
    CHECK(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED));
    int code=probe();
    CoUninitialize();
    return code;
}
