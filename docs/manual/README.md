# Manual de usuario de Maphex

Esta guía explica, paso a paso, las tareas básicas de Maphex: crear un proyecto, subir y
procesar variables, verlas en el mapa, y escribir, aplicar y visualizar un modelo. Al final
explica cómo cambiar los ajustes de un proyecto y los del sistema (memoria y workers).

Las capturas vienen de un proyecto de ejemplo, **Manual Colombia**, con 3 dimensiones y 3
variables en cada una:

| Dimensión | Variables |
|---|---|
| Ambiental | `AMB_007` pendiente · `AMB_008` elevación · `AMB_031` zonas de falla |
| Social | `SOC_001` desocupados · `SOC_012` analfabetismo · `SOC_036` tipología territorial |
| Socioeconómico | `SOE_002` · `SOE_003` · `SOE_004` |

En cada captura, los **recuadros rojos numerados** marcan dónde se hace clic o qué se mira.
El número del recuadro corresponde al número del paso en el texto.

> [!NOTE]
> La interfaz de Maphex está en inglés. Este manual nombra cada botón tal como aparece en
> pantalla, en **negrita**, por ejemplo **Create Project**.

## Contenido

1. [Conceptos básicos](#1-conceptos-básicos)
2. [La barra superior y el cambio de proyecto](#2-la-barra-superior-y-el-cambio-de-proyecto)
3. [Crear un proyecto](#3-crear-un-proyecto)
4. [Subir variables](#4-subir-variables)
5. [Procesar las variables](#5-procesar-las-variables)
6. [Visualizar las variables en el mapa](#6-visualizar-las-variables-en-el-mapa)
7. [Crear un modelo en YAML](#7-crear-un-modelo-en-yaml)
8. [Aplicar el modelo](#8-aplicar-el-modelo)
9. [Visualizar el modelo](#9-visualizar-el-modelo)
10. [Ajustes de un proyecto](#10-ajustes-de-un-proyecto)
11. [Ajustes del sistema: memoria y workers](#11-ajustes-del-sistema-memoria-y-workers)
12. [Eliminar un proyecto](#12-eliminar-un-proyecto)
13. [Problemas frecuentes](#13-problemas-frecuentes)

---

## 1. Conceptos básicos

- **Proyecto**: un área de estudio con sus datos, su modelo y sus resultados. Cada proyecto
  guarda todo en su propia carpeta de resultados.
- **Malla (mesh)**: el área que se divide en hexágonos H3. Para Colombia se usa
  **Colombia (DANE)**, que incluye los municipios y el mar. Para otros países se usa el contorno
  del país (Natural Earth o geoBoundaries) o un archivo propio.
- **Variable**: un dato geográfico (GeoTIFF, shapefile, GeoPackage, GeoJSON o CSV) que se
  convierte a un valor por hexágono. Va en una carpeta propia, cuyo nombre es su código, por
  ejemplo `AMB_007`.
- **Dimensión**: un grupo de variables, por ejemplo *ambiental*, *social* o *socioeconómico*.
- **Procesar**: convierte todas las variables a hexágonos y arma la **tabla maestra**, una tabla
  con una fila por hexágono y una columna por variable.
- **Modelo**: un archivo YAML que dice cómo se convierte cada columna de la tabla maestra en un
  puntaje de 1 a 5 y con qué pesos se combinan esos puntajes. **Aplicar** el modelo calcula el
  puntaje de cada hexágono y dibuja el mapa.

El orden de trabajo es siempre el mismo: **Projects → Data → Map → Model**, igual que los pasos
de la barra superior.

## 2. La barra superior y el cambio de proyecto

La barra superior está en todas las pantallas. En el centro están los pasos (**Projects**,
**Data**, **Map**, **Model**). A la izquierda, junto al logo, está el **selector de proyecto**:
muestra en qué proyecto estás y permite cambiar de proyecto sin volver al inicio.

![Selector de proyecto abierto](img/17-cambiar-proyecto.png)

1. Haz clic en **Project** (con el nombre del proyecto actual) para abrir el menú. Arriba
   dice en qué proyecto estás y cuál es su malla.
2. En **Switch to** aparecen los demás proyectos. Elige uno para ir directo a él. Sigues en la
   misma pestaña: si estabas en **Map**, ves el mapa del otro proyecto.
3. **All projects** vuelve al selector de proyectos, donde puedes crear uno nuevo.

> [!TIP]
> El menú se cierra con `Esc` o haciendo clic fuera de él. Cambiar de proyecto no detiene
> un procesamiento ni un modelo que estén corriendo.

## 3. Crear un proyecto

La pantalla **Projects** lista los proyectos existentes. Cada tarjeta muestra la malla, el
estado (**Draft** si todavía no se procesó, **Processed** si ya se procesó) y la cantidad de
carpetas de variables.

![Pantalla de proyectos](img/01-proyectos.png)

1. Haz clic en **New project**.
2. **Engine settings** abre los ajustes del sistema (ver la [sección 11](#11-ajustes-del-sistema-memoria-y-workers)).

### 3.1 Llenar el formulario

![Formulario de nuevo proyecto](img/03-nuevo-proyecto.png)

1. **Project name**: el nombre del proyecto, por ejemplo `Manual Colombia`.
2. **Map mesh**: escribe el país y elige la malla de la lista. Para Colombia elige
   **Colombia (DANE)**, la opción recomendada.

   ![Buscar la malla](img/02-malla-buscar.png)

   Con **Upload** puedes subir tu propio contorno: GeoJSON, GeoPackage, GeoParquet o un
   shapefile comprimido en `.zip` con sus archivos `.shx`, `.dbf` y `.prj`.
3. **Results folder**: la carpeta donde se guardan los datos y resultados del proyecto.
   Escríbela o búscala con **Choose**. Mejor una carpeta vacía.
4. **Description** es opcional. Al terminar, haz clic en **Create Project**.

> [!IMPORTANT]
> Solo la malla **Colombia (DANE)** tiene mar. Con cualquier otra malla no hay modelo
> `offshore`. Para estudiar tierra y mar por separado en otro país se necesitan dos proyectos.

### 3.2 Resolución (opcional)

El botón **Resolution**, arriba a la derecha del formulario, permite fijar la resolución
antes de crear el proyecto. La mayoría de los proyectos no lo necesita.

![Resolución al crear el proyecto](img/04-resolucion-nuevo.png)

- **Processing resolution**: el tamaño de los hexágonos en que se calculan los valores (por
  defecto 8). Un número más alto da hexágonos más pequeños, más detalle y procesos más largos.
- **Visualization resolution**: el tamaño de los hexágonos con que se dibuja el mapa (por
  defecto 6). Cambiarla solo vuelve a dibujar el mapa.

Estos valores se pueden cambiar después (ver la [sección 10](#10-ajustes-de-un-proyecto)).

## 4. Subir variables

Al crear el proyecto se abre la pantalla **Data** (**Add your data**).

![Pantalla de datos vacía](img/05-datos-vacio.png)

1. El campo de ruta recibe la carpeta de **una variable** o la carpeta de **varias variables**.
2. **Browse** abre un explorador de carpetas.
3. El selector de proyecto muestra en qué proyecto estás cargando los datos.

### 4.1 Cómo organizar las carpetas

Cada variable va en su propia carpeta, y el nombre de esa carpeta es su código. Para subir
varias de una vez, ponlas todas dentro de una carpeta por dimensión:

```
manual_datos/
├── ambiental/
│   ├── AMB_007/   pendientes.tif
│   ├── AMB_008/   elevaci_n.tif
│   └── AMB_031/   zonas_fallas.shp (+ .shx .dbf .prj .cpg)
├── social/
│   ├── SOC_001/   tasa_de_desocupados_colombia_2024_in.csv
│   ├── SOC_012/   analfabetismo_2018.csv
│   └── SOC_036/   tipologia_territorial_2025.csv
└── socioeconomico/
    ├── SOE_002/   soe_002.gpkg
    ├── SOE_003/   soe_003.gpkg
    └── SOE_004/   soe_004.gpkg
```

> [!NOTE]
> Una carpeta de variable lleva **un solo conjunto de datos**. Un shapefile cuenta como uno
> solo, con todos sus archivos acompañantes (`.shx`, `.dbf`, `.prj`...).

### 4.2 Elegir la carpeta

Haz clic en **Browse** y navega hasta la carpeta de la dimensión.

![Elegir una carpeta](img/06-explorar-carpeta.png)

1. Haz clic en la carpeta de la dimensión, en este caso `ambiental`.
2. Haz clic en **Use this folder**.

También puedes pegar la ruta directamente en el campo. Se aceptan `~` y variables de entorno.

### 4.3 Revisar y agregar el lote

Maphex muestra lo que va a copiar antes de hacerlo:

![Lote de variables ambientales](img/07-lote-ambiental.png)

1. La carpeta elegida.
2. **Dimension**: la dimensión a la que entran las variables. Para la primera carpeta, Maphex
   propone una dimensión nueva con el nombre de la carpeta (`ambiental`).
3. Una fila por variable: el formato (GEOTIFF, SHP, CSV...), el tamaño, el código y el relleno
   (**Fill** y **Where**, ver la [sección 4.5](#45-relleno-de-datos-faltantes)). Desmarca una
   fila para no incluirla.
4. Haz clic en **Add 3** para copiar las 3 variables al proyecto.

### 4.4 Agregar otra dimensión

Maphex propone la dimensión según el **nombre de la carpeta**. Si la carpeta se llama igual que
una dimensión del proyecto, las variables entran a esa dimensión; si no, propone una dimensión
nueva con ese nombre. Para una sola variable (por ejemplo `social/SOC_001`) se usa el nombre de
la carpeta que la contiene.

![Dimensión nueva propuesta por el nombre de la carpeta](img/08-nueva-dimension.png)

1. La carpeta `social`.
2. **Dimension** muestra **New dimension…** con el nombre `social` ya escrito. Puedes cambiarlo,
   o elegir una dimensión existente de la lista.
3. Debajo, una frase dice a dónde van las variables: *These 3 variables go into a new
   dimension **social***. Revísala antes de hacer clic en **Add 3**.

Si eliges una dimensión existente que no coincide con el nombre de la carpeta, la frase se
pone en rojo y lo advierte:

![Aviso de dimensión distinta a la carpeta](img/08b-dimension-aviso.png)

1. Se eligió `ambiental` para la carpeta `socioeconomico`.
2. El aviso dice cuántas variables tiene ya esa dimensión y que la carpeta se llama distinto.
   Si fue un error, elige otra dimensión o **New dimension…** antes de agregar.

Repite el proceso con `socioeconomico`. Al final, **In this project** muestra las 3
dimensiones con sus 3 variables cada una.

![Variables del proyecto](img/09-lista-variables.png)

1. Haz clic en una dimensión para ver sus variables.
2. El botón de ajustes de una variable (icono de controles) abre su relleno.
3. La **X** quita la variable del proyecto, junto con sus resultados.

### 4.5 Relleno de datos faltantes

Algunos hexágonos pueden quedar sin dato, por ejemplo entre dos municipios o fuera de un
raster. El **relleno** decide qué valor reciben durante el procesamiento.

![Ajustes de una variable](img/10-ajustes-variable.png)

- **Fill**: los métodos de relleno, en orden. Cada uno rellena lo que dejó vacío el anterior.
  - `spatial`: el promedio de los hexágonos vecinos.
  - `region`: el valor del municipio (o del área de la malla).
  - `nearest`: el valor más cercano.
  - `median` / `mean`: la mediana o el promedio de la variable.
  - Un número: un valor fijo.
  - `none`: no rellena; el modelo decide qué puntaje recibe el hueco (`absent`).
- **Where**: dónde se rellena: `everywhere` (todo), `land` (solo tierra) o `sea` (solo mar).
  Un dato que solo existe en tierra, como el analfabetismo, conviene rellenarlo en `land`. Con
  `everywhere`, el mar también recibe un valor.

Haz clic en **Save** para guardar. El cambio se usa desde el siguiente procesamiento.

## 5. Procesar las variables

Debajo de la lista de variables están los botones **Process** y **Resolution**.

![Botones de procesar y resolución](img/11-procesar.png)

1. **Process** convierte todas las variables a hexágonos y arma la tabla maestra.
2. **Resolution** abre los ajustes del proyecto (ver la [sección 10](#10-ajustes-de-un-proyecto)).

Mientras procesa, Maphex muestra el paso actual, el porcentaje y la lista de pasos.

![Procesando](img/13-procesando.png)

- Puedes seguir usando la aplicación, cambiar de pestaña o de proyecto mientras procesa.
- Mientras corre, los datos del proyecto quedan bloqueados: no se pueden agregar ni quitar
  variables.
- **Abort** detiene el procesamiento.

> [!TIP]
> La primera vez que se procesa un proyecto se arma toda la tabla maestra, lo que tarda más.
> Las siguientes veces solo se procesan las variables que cambiaron.

Cuando termina, el proyecto queda como **Processed** en la pantalla de proyectos y sus variables se pueden ver en el mapa.

## 6. Visualizar las variables en el mapa

La pestaña **Map** muestra cada variable sobre los hexágonos.

![Mapa de una variable](img/18-mapa-variable.png)

1. **Input variables** muestra las variables tal como se subieron. **Model** muestra los
   resultados del modelo (ver la [sección 9](#9-visualizar-el-modelo)).
2. Haz clic en una dimensión para desplegar sus variables.
3. Haz clic en una variable para dibujarla. Su código y su dimensión aparecen arriba del mapa.
4. La leyenda muestra el rango de valores, de azul (bajo) a rojo (alto). **No data** marca
   los hexágonos sin dato.
5. **Opacity** cambia la transparencia de la capa para ver el mapa base debajo.

Se puede acercar o alejar con la rueda del mouse y desplazar arrastrando. Al pasar el cursor
sobre un hexágono aparece su valor.

## 7. Crear un modelo en YAML

> [!NOTE]
> Esta sección cubre solo lo básico. Las estructuras y combinaciones que admite el modelo
> (tipos de puntaje, normalización, agregación, zonificación, varios modelos) se explican en
> un documento aparte.

### 7.1 El archivo generado

La pestaña **Model** abre el editor del modelo. La primera vez, Maphex genera un modelo a partir
de las variables del proyecto: un criterio por dimensión, una hoja por variable y pesos iguales.

![Modelo generado](img/20-modelo-generado.png)

1. La pestaña **Model**.
2. El editor: el archivo `model/model.yaml` del proyecto, con comentarios que explican su forma.
3. El diagrama: el mismo archivo dibujado como árbol. Se actualiza mientras escribes.

### 7.2 La estructura del modelo

El modelo tiene tres niveles:

```
criteria  →  subgroups  →  leaves
(criterio)   (subcriterio)  (hoja: una columna de la tabla maestra)
```

- Cada **hoja** (`leaves`) convierte una columna en un puntaje de **1 (peor) a 5 (mejor)**.
- Los puntajes de las hojas se promedian con sus pesos (`weight`) para dar el del subcriterio.
  Los subcriterios dan el del criterio, y los criterios el puntaje global.
- En cada nivel los pesos deberían sumar 1.

Este es el modelo de ejemplo del manual (archivo completo: [modelo-ejemplo.yaml](modelo-ejemplo.yaml)).
Muestra un criterio completo; los otros dos siguen la misma forma:

```yaml
criteria:
  - key: ambiental          # nombre interno del criterio
    name: Ambiental         # nombre que se muestra
    weight: 0.4             # peso del criterio en el puntaje global
    subgroups:
      - key: terreno
        weight: 1.0
        leaves:
          # pendiente en grados: menos pendiente, mejor
          - code: AMB-007
            column: AMB_007   # columna de la tabla maestra (el código de la variable)
            type: range       # puntaje por rangos de valores
            weight: 0.4
            bins: [[null, 6, 5], [6, 12, 4], [12, 18, 3], [18, 24, 2], [24, null, 1]]
            absent: 1         # puntaje de un hexágono sin dato
          # zonas de falla: presencia = 1, sin falla = 5
          - code: AMB-031
            column: AMB_031
            type: map         # puntaje por valor exacto
            weight: 0.3
            map: {"1": 1}
            absent: 5
```

Las claves básicas de una hoja:

| Clave | Qué es |
|---|---|
| `code` | Un nombre para la hoja, como aparece en los reportes. |
| `column` | La columna de la tabla maestra: el código de la variable, por ejemplo `AMB_007`. |
| `type` | Cómo se calcula el puntaje: `range` (rangos), `map` (valor exacto), `minmax` (estira el rango de los datos a 1-5), `direct` (el valor ya es un puntaje). |
| `bins` | Para `range`: una lista de `[desde, hasta, puntaje]`. `null` significa sin límite. Cada rango incluye el límite superior y excluye el inferior. |
| `map` | Para `map`: `{"valor": puntaje}`. |
| `weight` | El peso de la hoja dentro de su subcriterio. |
| `absent` | El puntaje de un hexágono que quedó sin dato: `5` si no tener dato significa que no hay restricción, `1` si significa no saber. |

### 7.3 Editar, revisar y guardar

Escribe o pega el modelo en el editor.

![Modelo editado](img/21-modelo-editado.png)

1. El editor con el modelo nuevo.
2. El diagrama muestra los 3 criterios (**Ambiental**, **Social**, **Socioeconomico**), sus
   subcriterios y sus hojas con el peso, el tipo y el valor de `absent`. **criteria add to**
   muestra la suma de los pesos de los criterios.
3. El estado del archivo: **Valid · unsaved** significa que la sintaxis es correcta pero el
   archivo no se ha guardado.
4. **Save** guarda el archivo y revisa su estructura.
5. **Apply** guarda y aplica el modelo (ver la [sección 8](#8-aplicar-el-modelo)).

Después de guardar, el estado pasa a **Saved**:

![Modelo guardado](img/22-modelo-guardado.png)

> [!TIP]
> **Examples** abre ejemplos de criterios y hojas listos para insertar en el editor.

### 7.4 Si hay errores

La sintaxis se revisa mientras escribes. Un error (por ejemplo una indentación incorrecta)
se marca en la línea y en la lista de abajo, y el diagrama espera a que el archivo sea válido.

![Errores en el modelo](img/23-modelo-error.png)

1. El estado indica cuántos errores hay. Mientras haya errores de sintaxis, **Apply** está
   desactivado.
2. La lista de problemas dice el tipo, la línea y el error. Al guardar aparecen también los
   errores de estructura, por ejemplo una hoja sin `column` o pesos que no suman 1.

> [!IMPORTANT]
> En YAML la indentación importa. Usa espacios, nunca tabuladores, y mantén alineadas las
> claves de un mismo nivel.

## 8. Aplicar el modelo

Haz clic en **Apply**. Maphex guarda el archivo y calcula el puntaje de cada hexágono.

![Aplicando el modelo](img/24-aplicando.png)

- La ventana muestra el paso actual y el avance. El botón **Apply** muestra el porcentaje.
- **Hide** oculta la ventana y la corrida sigue. Desde otras pestañas, la barra superior
  muestra **Applying the model** con el porcentaje, y se puede volver a abrir haciendo clic.
- **Stop** detiene la corrida.

> [!NOTE]
> Cuando el archivo del modelo cambia y no se ha aplicado, la pantalla **Model** muestra el
> aviso **The model map is out of date**. Aplicar el modelo pone el mapa al día.

Cada aplicación guarda su resultado en `MCDA/runs/` dentro de la carpeta del proyecto. El
mapa muestra siempre la más reciente. La línea **model runs** de la pantalla Model dice
cuántas corridas hay y cuánto ocupan, y permite borrar las viejas.

## 9. Visualizar el modelo

En **Map**, cambia a **Model**:

![Mapa del modelo completo](img/25-mapa-modelo.png)

1. Elige **Model** en lugar de **Input variables**.
2. **Complete model** muestra el puntaje global: la combinación de todos los criterios.
3. Debajo hay un mapa por criterio (**Ambiental**, **Social**, **Socioeconomico**).
4. La leyenda muestra el rango de puntajes, de 1 (peor, azul) a 5 (mejor, rojo).

Elige un criterio para ver solo su puntaje:

![Mapa de un criterio](img/26-mapa-criterio.png)

1. El criterio **Social**: el puntaje de sus hojas, antes de combinarse con los demás criterios.

> [!TIP]
> En la captura el mar también tiene puntaje porque las variables se rellenaron con
> **Where: everywhere** (ver la [sección 4.5](#45-relleno-de-datos-faltantes)). Para que el
> mar quede sin dato, rellena las variables de tierra con `land` y vuelve a procesar.

## 10. Ajustes de un proyecto

Los ajustes de un proyecto se abren con **Resolution** en la pantalla **Data**, o con
**Resolution & config** en el panel del mapa.

![Ajustes del proyecto](img/12-ajustes-proyecto.png)

- **Processing resolution**: el tamaño de los hexágonos en que se calculan los valores.
  Cambiarla obliga a reprocesar todo el proyecto.
- **Visualization resolution**: el tamaño de los hexágonos del mapa. Solo vuelve a dibujar.
- **Coordinate system**: siempre `EPSG:4326` (WGS84); no hay nada que elegir.
- **With every run**: salidas opcionales de cada corrida:
  - **Master table as CSV**: la tabla maestra también en CSV (puede pesar gigabytes).
  - **Model tables as CSV**: las tablas de criterios y subcriterios en CSV.
  - **Score statistics**: un CSV pequeño con estadísticas de los puntajes.
  - **H3 code in the map tooltips**: muestra el código H3 del hexágono al pasar el cursor.
  - **Keep the computer awake during runs**: evita que el equipo se suspenda durante una
    corrida larga.

Haz clic en **Save settings** para guardar. La etiqueta **Default values** de arriba indica que el
proyecto usa los valores por defecto. Los cambios se aplican desde la siguiente corrida.

> [!NOTE]
> Los ajustes de un proyecto tienen prioridad sobre los del sistema. Si un proyecto no cambia
> un valor, usa el del sistema.

## 11. Ajustes del sistema: memoria y workers

Los ajustes del sistema son de este computador y valen para todos los proyectos. Se abren con
**Engine settings** en la pantalla **Projects**.

![Botón de ajustes del sistema](img/14a-boton-motor.png)

1. Haz clic en **Engine settings**.

> [!TIP]
> El campo **Find a setting** filtra la lista. Por ejemplo, escribe `engine memory` para ir directo al
> ajuste de memoria del motor.
>
> ![Buscar un ajuste](img/16-ajustes-motor-filtro.png)

### 11.1 Memoria y CPU

En la sección **CPUs and memory**:

![Memoria y CPU](img/14-ajustes-motor-memoria.png)

1. **Engine CPUs** (`APP_CPUS`): cuántos CPU usa el motor. Por defecto 8.
2. **Engine memory** (`APP_MEM_LIMIT`): cuánta memoria usa el motor, por ejemplo `8g` o `20g`.
   Por defecto `8g`. Con poca memoria, el sistema mata procesos a mitad de la corrida y el
   error dice *terminated abruptly*: en ese caso, sube este valor.

Otros ajustes de la misma sección:

- **Fit to this machine**: si está activado, un valor mayor a lo que Docker puede dar en este
  computador se baja automáticamente, y la corrida lo avisa.
- **Database CPUs** / **Database memory**: los recursos de la base de datos.
- **Most CPUs / Most memory a project may ask for**: el máximo que puede pedir un proyecto.
- **Most workers per stage**: el máximo de workers en cualquier paso.

### 11.2 Workers

Los workers son los procesos que trabajan en paralelo en cada paso del procesamiento. Más
workers terminan antes, pero usan más memoria. Están en la sección **Workers per stage**:

![Workers por paso](img/15-ajustes-motor-workers.png)

1. **Ingest workers** (`INGEST_WORKERS`): archivos que se leen en paralelo. `0` los lee de a uno.
2. **Raster workers** (`RASTER_WORKERS`): rasters que se procesan en paralelo. Cada uno carga
   un raster completo en memoria; en un equipo con poca memoria, `1` o `2` es lo más seguro.
3. **H3 conversion workers** (`H3_WORKERS`): capas vectoriales convertidas a H3 en paralelo.
4. **Database load workers** (`LOAD_WORKERS`): variables cargadas a la base de datos en paralelo.
5. **Save settings** guarda los cambios.

Un campo vacío (**automatic**) deja que el motor decida según los CPU y la memoria disponibles.
**Default** devuelve un campo a su valor por defecto. Los cambios se aplican desde la siguiente
corrida.

> [!IMPORTANT]
> Si una corrida falla por memoria, primero baja **Raster workers** y **H3 conversion workers**
> a `1` o `2`. Si sigue fallando, sube **Engine memory**.

> [!CAUTION]
> Los ajustes de **Connection** y **Docker** (usuario y contraseña de la base de datos, nombre
> del proyecto de Docker) se fijan al instalar y no se cambian desde aquí. Cambiarlos puede
> dejar al motor sin acceso a la base de datos.

## 12. Eliminar un proyecto

En la pantalla **Projects**, pasa el cursor sobre la tarjeta del proyecto:

![Botón de eliminar](img/27-borrar-boton.png)

1. Haz clic en el icono de la papelera, arriba a la derecha de la tarjeta.

Se abre una ventana que dice exactamente qué se borra y qué se conserva:

![Confirmar la eliminación](img/28-borrar-confirmar.png)

1. **Removed**: las carpetas que crearon Maphex y el motor dentro de la carpeta del proyecto
   (`in/`, `out/`, `model/`, `config/`, `MCDA/` y `mesh/`, las que existan) y la base de datos
   del proyecto.
2. **Kept**: la carpeta que elegiste al crear el proyecto se conserva, con todo lo demás que
   tenga dentro.
3. Escribe el nombre del proyecto **exactamente** como aparece (mayúsculas y espacios
   incluidos).
4. **Delete project** se activa solo cuando el nombre coincide.

> [!CAUTION]
> La eliminación no se puede deshacer: los datos procesados, el modelo y sus resultados se
> pierden. Los archivos originales de las variables, en las carpetas de donde las subiste, no
> se tocan: Maphex trabaja con copias.

> [!NOTE]
> Si otro proyecto usa la misma carpeta, no se borra ninguna carpeta (solo la base de datos y el
> proyecto de la lista), para no borrar los datos del otro proyecto. Tampoco se puede eliminar un
> proyecto mientras está procesando o aplicando el modelo.

## 13. Problemas frecuentes

| Problema | Qué hacer |
|---|---|
| Las variables de una carpeta quedaron en la dimensión equivocada | Quítalas con la **X** y vuelve a agregarlas en la dimensión correcta (ver la [sección 4.4](#44-agregar-otra-dimensión)). |
| **Process** está desactivado | El proyecto no tiene variables, o hay otra corrida en curso. |
| La corrida falla con *terminated abruptly* | Falta memoria: baja los workers o sube **Engine memory** (ver la [sección 11](#11-ajustes-del-sistema-memoria-y-workers)). |
| **Apply** está desactivado | El modelo tiene errores de sintaxis: revisa la lista debajo del editor. |
| El diagrama dice **Nothing to draw yet** | El archivo no tiene `criteria`, o todavía tiene errores. |
| El mapa del modelo no refleja los cambios | El modelo se guardó pero no se aplicó: haz clic en **Apply**. |
| Al eliminar un proyecto aparece *Could not remove* | Las carpetas son de root y el contenedor del motor no estaba disponible: bórralas con `sudo rm -rf` como indica el mensaje. |
| Un hexágono del modelo no tiene puntaje | A una de sus hojas le falta dato y no tiene `absent`: agrega `absent` a la hoja. |
