@echo off
title ComfyUI-4080-VideoNode-port8188
set ROOT=F:\Comfyui-WF-2026.8.8
set MODELS=%ROOT%\ComfyUI\models
set CN=%ROOT%\ComfyUI\custom_nodes

echo ============================================================
echo  ComfyUI 4080 Video Render Node  (parallel with 3080ti)
echo ============================================================
echo.

echo [1/3] Checking install...
if not exist "%ROOT%\python\python.exe" echo   [MISSING] %ROOT%\python\python.exe
if not exist "%ROOT%\ComfyUI\main.py" echo   [MISSING] %ROOT%\ComfyUI\main.py

echo [2/3] Checking required video models (minimax_h3_hybrid workflow)...
if not exist "%MODELS%\diffusion_models\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors" echo   [MISSING] diffusion_models\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors
if not exist "%MODELS%\text_encoders\qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors" echo   [MISSING] text_encoders\qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors
if not exist "%MODELS%\vae\minimax_h3_video_vae_fp16.safetensors" echo   [MISSING] vae\minimax_h3_video_vae_fp16.safetensors
if not exist "%MODELS%\vae\minimax_h3_audio_vae_fp32.safetensors" echo   [MISSING] vae\minimax_h3_audio_vae_fp32.safetensors
if not exist "%MODELS%\latent_upscale_models\minimax_h3_latent_upscaler_3d_fp16.safetensors" echo   [MISSING] latent_upscale_models\minimax_h3_latent_upscaler_3d_fp16.safetensors
if not exist "%MODELS%\loras\MysticXXX_MMH3-V1.safetensors" echo   [MISSING] loras\MysticXXX_MMH3-V1.safetensors
if not exist "%MODELS%\loras\minimax_h3_turbo_v4_step600_ema_pruned_comfyui.safetensors" echo   [MISSING] loras\minimax_h3_turbo_v4_step600_ema_pruned_comfyui.safetensors
if not exist "%MODELS%\loras\wushu_spatial_physics_v2_1000_pruned.safetensors" echo   [MISSING] loras\wushu_spatial_physics_v2_1000_pruned.safetensors

echo [3/3] Checking custom nodes...
if not exist "%CN%\ComfyUI-H3-Motion-Context" echo   [MISSING] custom_nodes\ComfyUI-H3-Motion-Context
if not exist "%CN%\minimax-h3-hybrid-cond" echo   [MISSING] custom_nodes\minimax-h3-hybrid-cond
if not exist "%CN%\ComfyUI-PT_H3ConcatAVLatent" echo   [MISSING] custom_nodes\ComfyUI-PT_H3ConcatAVLatent
if not exist "%CN%\comfyui-kjnodes" echo   [MISSING] custom_nodes\comfyui-kjnodes
if not exist "%CN%\comfyui-videohelpersuite" echo   [MISSING] custom_nodes\comfyui-videohelpersuite
if not exist "%CN%\reservedvram" echo   [MISSING] custom_nodes\reservedvram
if not exist "%CN%\ComfyMath" echo   [MISSING] custom_nodes\ComfyMath
if not exist "%CN%\ComfyUI-FirstframeLastframeExtractor" echo   [MISSING] custom_nodes\ComfyUI-FirstframeLastframeExtractor

echo.
echo Any [MISSING] above = copy that file from 3080ti D:\Comfyui-WF-2026.8.8 first.
echo.
echo Starting ComfyUI on port 8188 ...
echo Workbench render node URL: http://127.0.0.1:8188
echo.

"%ROOT%\python\python.exe" "%ROOT%\ComfyUI\main.py" --listen 0.0.0.0 --dont-upcast-attention --preview-method auto --disable-smart-memory --disable-cuda-malloc

echo.
echo ComfyUI exited. Press any key to close...
pause >nul
