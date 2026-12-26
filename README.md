# Compresores Volumétricos Rotativos: Diagramas p–V y Simulación 3D

Documento técnico interactivo y laboratorio de simulación 3D en WebGL que explica y visualiza en tiempo real el funcionamiento y el ciclo termodinámico $p$-$V$ de dos compresores volumétricos rotativos de relación de volumen interna fija ($v_i$):

1. **Compresor de Tornillo Helicoidal (4+6 lóbulos conjugados)**
2. **Compresor de Paletas Deslizantes (rotor excéntrico de 8 paletas)**

## Acceso en línea

🔗 **[Abrir documento interactivo y simulación 3D](https://bruala33.github.io/compresores-rotativos-3d/)**

## Contenido incluido

- Explicación detallada del fundamento termodinámico de relación de volumen interna fija ($v_i = V_1 / V_2$, $p_i = p_1 \cdot v_i^n$).
- Diagramas $p$-$V$ interactivos en condiciones de **diseño ($p_d = p_i$)** y **sobrecompresión ($p_d < p_i$)** para ambos compresores.
- Tabla comparativa técnica y ecuaciones del trabajo indicado y pérdidas por desajuste de presiones.
- **Simulador 3D WebGL interactivo** sin dependencias externas:
  - Rotores helicoidales 4+6 generados por tallado conjugado virtual, carcasa transparente en «8» y engranajes de sincronización.
  - Estator con aletas, rotor excéntrico ranurado y 8 paletas deslizantes con contacto continuo y cámaras en media luna.
  - Vista comparativa dual 3D en simultáneo.
  - Diagrama $p$-$V$ sincronizado cuadro a cuadro con una cámara rastreada en 3D, controles de $p_d$, $v_i$, $n$, ángulo manual $\theta$, transparencia de carcasa y vista explosionada.
