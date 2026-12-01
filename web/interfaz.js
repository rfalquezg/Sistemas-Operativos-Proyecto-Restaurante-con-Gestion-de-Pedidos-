// GESTION DE PEDIDOS
// Cocina animada: cada cocinero es un hilo de Python.
//
// Python ejecuta los hilos de verdad y registra cada operación
// (esperar, entrar, consultar, validar, reservar, rechazar, salir).
// Esta página reproduce esos eventos moviendo a los cocineros:
//   fogón -> (fila del mutex) -> sección crítica -> pase.

const $ = (id) => {
    const elemento = document.getElementById(id);

    if (!elemento) {
        throw new Error(
            `Falta el elemento #${id} en index.html`
        );
    }

    return elemento;
};

let resultado = null;
let indice = 0;
let temporizador = null;
let pausado = false;
let secuencia = 0;

// Token de la escena: invalida animaciones pendientes al reiniciar.
let escena = 0;

let historial = [];
let confirmados = 0;
let rechazados = 0;

let reservasVistas = new Set();
let pedidosActuales = new Map();

// Platos entregados en el pase (true = duplicado).
let platos = [];
let entregas = 0;

// Estado visual del mutex.
let duenoMutex = null;   // hilo que tiene el mutex
let filaMutex = [];      // hilos bloqueados, en orden de llegada

// Cocineros dibujados en la cocina.
// número -> { fig, lugar, slot, reservo, dup, timer }
let chefs = new Map();

// Orden en que entran a la zona crítica (sin mutex se amontonan).
let ordenZona = [];

const MAX_FILA = 5;

const descripcion = {
    "basico-false":
        "Pollo representado como entero. Sin mutex, " +
        "todos los cocineros entran a la vez al refrigerador.",

    "basico-true":
        "Pollo representado como entero. Con mutex, " +
        "los cocineros hacen fila y entran de uno en uno.",

    "complejo-false":
        "Lasaña preparada en un diccionario. Sin mutex, " +
        "varios cocineros pueden llevarse la misma lasaña.",

    "complejo-true":
        "Lasaña preparada en un diccionario. Con mutex, " +
        "cada cocinero espera en la fila a que se libere la vitrina."
};


// Obtener la configuracion seleccionada.
function seleccion() {
    const [tipo, modo] = $("version").value.split("-");

    const cocineros = Number($("cocineros").value);
    const stock = Number($("stock").value);

    if (
        !Number.isInteger(cocineros) ||
        cocineros < 2 ||
        cocineros > 6 ||
        !Number.isInteger(stock) ||
        stock < 0 ||
        stock > 10
    ) {
        throw new Error(
            "Ingresa entre 2 y 6 cocineros " +
            "y entre 0 y 10 unidades."
        );
    }

    return {
        tipo,
        con_mutex: modo === "true",
        cocineros,
        stock
    };
}


// Consultar la simulacion ejecutada por Python.
async function consultarAPI(configuracion) {
    const respuesta = await fetch("/api/simular", {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(configuracion)
    });

    const datos = await respuesta.json();

    if (!respuesta.ok) {
        throw new Error(
            datos.error || "No se pudo ejecutar la simulación."
        );
    }

    return datos;
}


// Detener la reproduccion.
function limpiarTimer() {
    clearTimeout(temporizador);
    temporizador = null;
    secuencia++;
}


// Cambiar el texto de un elemento HTML.
function establecerTexto(id, texto) {
    $(id).textContent = texto;
}


// Crear elementos visuales.
function crearElemento(etiqueta, clase = "", texto) {
    const elemento = document.createElement(etiqueta);

    if (clase) {
        elemento.className = clase;
    }

    if (texto !== undefined) {
        elemento.textContent = String(texto);
    }

    return elemento;
}


// "cocinero 1" -> 1
function numeroDe(hilo) {
    return Number((hilo.match(/\d+/) || [])[0]);
}


// "cocinero 1" -> "Cocinero 1"
function nombreBonito(hilo) {
    return hilo.replace("cocinero", "Cocinero");
}


// ¿La simulación actual usa mutex?
function usaMutex() {
    return resultado
        ? resultado.con_mutex
        : $("version").value.endsWith("true");
}


// Emoji del recurso (pollo o lasaña).
function emojiRecurso() {
    return $("resource-emoji").textContent;
}


// Duración de una caminata según la velocidad.
function viaje() {
    return Math.round(700 / Number($("speed").value));
}


// Ejecutar algo más tarde, salvo que la escena se reinicie.
function despues(ms, accion) {
    const token = escena;

    setTimeout(() => {
        if (token === escena) accion();
    }, ms);
}


// Cambiar entre representacion basica y compleja.
function cambiarModo() {
    establecerTexto(
        "scenario-tip",
        descripcion[$("version").value]
    );

    const config = seleccion();
    const basico = config.tipo === "basico";

    establecerTexto(
        "resource-description",
        basico
            ? "Refrigerador · variable entera"
            : "Vitrina caliente · diccionario"
    );

    establecerTexto(
        "mutex-status",
        config.con_mutex
            ? "🔒 Con exclusión mutua"
            : "○ Sin exclusión mutua"
    );

    establecerTexto("resource-name", basico ? "Pollo" : "Lasaña");
    establecerTexto("resource-emoji", basico ? "🍗" : "🍝");
    establecerTexto(
        "resource-kind",
        basico ? "pollo = int" : "platos_preparados = dict"
    );

    $("resource-card").classList.toggle("warm", !basico);
}


// =============================================
// ESCENA: fogones, comandas, fila y zona crítica
// =============================================

// Dibujar fogones, comandas y cocineros en su lugar.
function armarEscena(cocineros, fantasma) {
    escena++;

    $("k-line").replaceChildren();
    $("order-list").replaceChildren();
    $("k-actors").replaceChildren();

    chefs = new Map();
    ordenZona = [];

    for (let i = 1; i <= cocineros; i++) {
        // Fogón del cocinero.
        const fogon = crearElemento("div", "stove");
        fogon.id = `stove-${i}`;

        const etiqueta = crearElemento("div", "stove-label");
        etiqueta.append(
            crearElemento("b", "", `Cocinero ${i}`),
            crearElemento(
                "span",
                "state",
                fantasma ? "Listo para empezar" : "Con comanda"
            )
        );

        fogon.append(crearElemento("div", "stove-top"), etiqueta);
        $("k-line").append(fogon);

        // Comanda en el riel.
        const ticket = crearElemento("div", "ticket");
        ticket.id = `order-${i}`;
        ticket.append(
            crearElemento("b", "", `Pedido #${i}`),
            crearElemento(
                "small",
                "",
                `1 ${$("resource-name").textContent.toLowerCase()}`
            ),
            crearElemento(
                "small",
                "ticket-state",
                fantasma ? "Por asignar" : "Pendiente"
            )
        );
        $("order-list").append(ticket);

        // Figura del cocinero.
        const fig = crearElemento("div", "chef" + (fantasma ? " ghost" : ""));
        fig.append(
            crearElemento("span", "chef-bubble", ""),
            crearElemento("span", "chef-body", "👨‍🍳"),
            crearElemento("b", "chef-tag", `C${i}`),
            crearElemento("span", "chef-item", "")
        );
        $("k-actors").append(fig);

        chefs.set(i, {
            fig,
            lugar: "casa",
            slot: 0,
            reservo: false,
            dup: false,
            timer: null
        });
    }

    // Marcas en el piso para la fila de espera.
    $("k-queue-spots").replaceChildren();

    for (let i = 0; i < MAX_FILA; i++) {
        const marca = crearElemento("span", "k-queue-spot");
        marca.style.left = `calc(100% - ${30 + i * 66}px)`;
        $("k-queue-spots").append(marca);
    }

    pintarZona();

    // Colocar sin animación (después de que el DOM se dibuje).
    chefs.forEach((_, numero) => colocar(numero, false));
}


// Posición de un elemento relativa a la cocina.
function rel(elemento) {
    const base = $("kitchen").getBoundingClientRect();
    const caja = elemento.getBoundingClientRect();

    return {
        x: caja.left - base.left,
        y: caja.top - base.top,
        w: caja.width,
        h: caja.height
    };
}


// Punto donde debe estar un cocinero según su lugar.
function puntoDe(numero) {
    const chef = chefs.get(numero);

    if (chef.lugar === "fila") {
        const r = rel($("k-queue"));
        const i = Math.max(
            0,
            filaMutex.indexOf(`cocinero ${numero}`)
        );

        return {
            x: r.x + r.w - 40 - Math.min(i, MAX_FILA - 1) * 66,
            y: r.y + r.h / 2 + 4
        };
    }

    if (chef.lugar === "zona") {
        const r = rel($("k-zone"));

        // Con mutex solo hay uno: va al centro, frente al refrigerador.
        if (usaMutex()) {
            return { x: r.x + r.w - 56, y: r.y + r.h / 2 };
        }

        // Sin mutex se amontonan: 2 columnas x 3 filas.
        const i = Math.max(0, ordenZona.indexOf(numero));

        return {
            x: r.x + 52 + (i % 2) * 92,
            y: r.y + 58 + Math.floor(i / 2) * 78
        };
    }

    if (chef.lugar === "pase") {
        const r = rel($("k-pass"));

        return {
            x: r.x + r.w / 2 + ((chef.slot % 4) - 1.5) * 62,
            y: r.y + r.h + 62
        };
    }

    // "casa": parado detrás de su fogón.
    const r = rel($(`stove-${numero}`));
    return { x: r.x + r.w / 2, y: r.y - 38 };
}


// Mover la figura a su punto (con o sin caminata).
function colocar(numero, animado = true) {
    const chef = chefs.get(numero);
    if (!chef) return;

    const p = puntoDe(numero);
    const destino = `translate(${p.x - 32}px, ${p.y - 40}px)`;
    const fig = chef.fig;

    // Los que están más abajo se dibujan delante.
    fig.style.zIndex = String(Math.round(p.y));

    if (fig.style.transform === destino) return;

    if (!animado) {
        fig.style.transition = "none";
        fig.style.transform = destino;
        fig.getBoundingClientRect();
        fig.style.transition = "";
        return;
    }

    $("kitchen").style.setProperty("--viaje", `${viaje()}ms`);
    fig.style.transform = destino;

    // Pasitos mientras camina.
    fig.classList.add("walking");
    clearTimeout(chef.timer);
    chef.timer = setTimeout(
        () => fig.classList.remove("walking"),
        viaje()
    );
}


// Cambiar de lugar a un cocinero.
function ir(numero, lugar) {
    const chef = chefs.get(numero);
    chef.lugar = lugar;

    if (lugar === "zona" && !ordenZona.includes(numero)) {
        ordenZona.push(numero);
    }

    if (lugar !== "zona") {
        ordenZona = ordenZona.filter((n) => n !== numero);
    }

    colocar(numero);
    pintarZona();
}


// Globo de diálogo (solo habla el hilo del paso actual).
function hablar(numero, texto) {
    chefs.forEach((chef, n) => {
        chef.fig.classList.toggle("talk", n === numero);
    });

    const chef = chefs.get(numero);
    chef.fig.querySelector(".chef-bubble").textContent = texto;
}


// Lo que el cocinero lleva en la mano.
function llevar(numero, texto) {
    chefs.get(numero).fig.querySelector(".chef-item").textContent = texto;
}


// Clases de estado de la figura.
function estadoFigura(numero, ...clases) {
    const fig = chefs.get(numero).fig;
    const caminando = fig.classList.contains("walking");
    const hablando = fig.classList.contains("talk");

    fig.className = ["chef", ...clases].join(" ");

    if (caminando) fig.classList.add("walking");
    if (hablando) fig.classList.add("talk");
}


// Texto y color del fogón.
function estadoFogon(numero, texto, clase = "") {
    const fogon = document.getElementById(`stove-${numero}`);
    if (!fogon) return;

    fogon.className = "stove" + (clase ? " " + clase : "");
    fogon.querySelector(".state").textContent = texto;
}


// Cambiar la comanda del riel.
function estadoComanda(numero, texto, clase) {
    const ticket = document.getElementById(`order-${numero}`);
    if (!ticket) return;

    ticket.className = "ticket " + clase;
    ticket.querySelector(".ticket-state").textContent = texto;
}


// Llevar el plato al pase y volver al fogón.
function irAlPase(numero) {
    const chef = chefs.get(numero);
    chef.slot = entregas++;

    ir(numero, "pase");

    despues(viaje() + 80, () => {
        platos.push(chef.dup);
        pintarPlatos();
        establecerTexto("tray-count", platos.length);
        llevar(numero, "");

        hablar(
            numero,
            chef.dup ? "⚠ Entregué un plato fantasma" : "🛎️ ¡Plato listo!"
        );

        despues(650, () => {
            ir(numero, "casa");
            estadoFigura(numero, "finished", chef.dup ? "dup" : "");
        });
    });
}


// Volver al fogón sin nada.
function volverVacio(numero) {
    llevar(numero, "🚫");
    ir(numero, "casa");
}


// Pintar la zona crítica y la fila según el modo.
function pintarZona() {
    const conMutex = usaMutex();
    const dentro = [...chefs.values()]
        .filter((c) => c.lugar === "zona").length;

    const zona = $("k-zone");
    zona.classList.toggle("busy", dentro > 0);
    zona.classList.toggle("crowded", !conMutex && dentro > 1);

    establecerTexto(
        "k-zone-label",
        conMutex
            ? dentro > 0
                ? "🔒 Sección crítica · ocupada"
                : "Sección crítica · 1 a la vez"
            : dentro > 1
                ? `⚠ ${dentro} cocineros a la vez`
                : "Sección crítica · sin control"
    );

    $("k-queue").classList.toggle("disabled", !conMutex);

    establecerTexto(
        "k-queue-note",
        conMutex
            ? filaMutex.length
                ? `${filaMutex.length} hilo(s) bloqueado(s) en el lock`
                : "Aquí esperan los hilos bloqueados"
            : "Sin mutex no hay fila: nadie espera"
    );

    const candado = $("k-lock");

    if (!conMutex) {
        candado.textContent = "🚫 Sin candado";
        candado.className = "k-lock off";
    } else if (duenoMutex) {
        candado.textContent = `🔒 ${nombreBonito(duenoMutex)}`;
        candado.className = "k-lock held";
    } else {
        candado.textContent = "🔓 Libre";
        candado.className = "k-lock";
    }
}


// Panel inferior: dueño del mutex y fila.
function pintarMutex() {
    const dueno = $("mutex-owner");
    const fila = $("mutex-queue");
    const candado = $("lock-icon");
    const panel = $("critical-info");
    const conMutex = usaMutex();

    candado.textContent = duenoMutex ? "🔒" : "🔓";
    candado.className =
        "runtime-symbol" +
        (!conMutex ? " off" : duenoMutex ? " held" : "");

    panel.classList.toggle("no-mutex", !conMutex);

    if (!conMutex) {
        candado.textContent = "🚫";
        dueno.textContent = "Sin mutex: todos entran a la vez";
        dueno.className = "mutex-owner off";
        fila.textContent = "Esperando: nadie (no hay candado)";
        pintarZona();
        return;
    }

    dueno.textContent = duenoMutex
        ? `🔒 Dueño: ${nombreBonito(duenoMutex)}`
        : "🔓 Dueño: nadie (libre)";

    dueno.className =
        "mutex-owner" + (duenoMutex ? " held" : "");

    fila.replaceChildren("En la fila: ");

    if (filaMutex.length === 0) {
        fila.append("nadie");
    }

    filaMutex.forEach((hilo, i) => {
        if (i > 0) fila.append(" ");
        fila.append(
            crearElemento("span", "queue-chip", nombreBonito(hilo))
        );
    });

    pintarZona();
}


// Dibujar las unidades del refrigerador.
function pintarUnidades(disponibles, total) {
    const fila = $("resource-units");
    fila.replaceChildren();

    const cantidad = Math.min(Math.max(total, disponibles), 9);

    for (let i = 0; i < cantidad; i++) {
        fila.append(
            crearElemento(
                "span",
                "unit" + (i < disponibles ? "" : " used"),
                emojiRecurso()
            )
        );
    }
}


// Un plato por cada reserva; marcado si fue duplicada.
function pintarPlatos() {
    const fila = $("tray-plates");
    fila.replaceChildren();

    platos.forEach((duplicado) => {
        fila.append(
            crearElemento(
                "span",
                "plate" + (duplicado ? " dup" : ""),
                duplicado ? "⚠️" : emojiRecurso()
            )
        );
    });
}


// Vista previa antes de ejecutar.
function vistaPrevia() {
    let config;

    try {
        config = seleccion();
    } catch (error) {
        return;
    }

    // No interrumpir una reproducción en curso.
    if (resultado && indice < resultado.movimientos.length) {
        return;
    }

    resultado = null;
    duenoMutex = null;
    filaMutex = [];
    platos = [];

    armarEscena(config.cocineros, true);

    establecerTexto("resource-count", config.stock);
    pintarUnidades(config.stock, config.stock);
    pintarPlatos();
    establecerTexto("tray-count", "0");

    $("resource-card").className =
        "k-fridge" + (config.tipo === "complejo" ? " warm" : "");

    establecerTexto(
        "resource-badge",
        config.stock > 0 ? "● Disponible" : "○ Agotado"
    );

    establecerTexto(
        "cook-progress",
        `${config.cocineros} hilos listos para iniciar`
    );

    pintarMutex();
}


// Preparar la cocina con los datos de Python.
function armarCocina(datos) {
    indice = 0;
    historial = [];
    confirmados = 0;
    rechazados = 0;
    entregas = 0;

    reservasVistas = new Set();
    pedidosActuales = new Map();

    duenoMutex = null;
    filaMutex = [];
    platos = [];

    $("log-body").replaceChildren();

    armarEscena(datos.cocineros, false);

    for (let i = 1; i <= datos.cocineros; i++) {
        pedidosActuales.set(i, "pendiente");
    }

    establecerTexto(
        "cook-progress",
        `${datos.cocineros} cocineros preparados`
    );

    establecerTexto("resource-count", datos.stock_inicial);
    establecerTexto("tray-count", "0");
    pintarUnidades(datos.stock_inicial, datos.stock_inicial);
    pintarPlatos();

    for (const id of [
        "stat-stock",
        "stat-reservas",
        "stat-rechazados",
        "stat-conflictos"
    ]) {
        establecerTexto(id, "—");
    }

    establecerTexto("logs-count", "0 operaciones registradas");
    establecerTexto("final-line", "Estado final: —");

    establecerTexto(
        "progress-label",
        `Paso 0 / ${datos.movimientos.length}`
    );

    $("progress-fill").style.width = "0%";

    establecerTexto(
        "resource-badge",
        datos.stock_inicial > 0 ? "● Disponible" : "○ Agotado"
    );

    $("resource-card").className =
        "k-fridge" +
        (datos.tipo === "complejo" ? " warm" : "") +
        (datos.stock_inicial === 0 ? " sold-out" : "");

    $("critical-info").classList.remove("active");

    establecerTexto("critical-text", "Los cocineros están preparados.");
    establecerTexto("critical-lock", "🔓 Libre");

    pintarMutex();

    establecerTexto("run-status", "Reproduciendo");
    $("run-status").className = "stage-status running";

    $("pause").disabled = false;
    $("step").disabled = false;
    $("restart").disabled = false;
    $("csv").disabled = true;

    $("pause").textContent = "⏸ Pausar";

    pausado = false;
}


// =============================================
// ANIMAR UN EVENTO DE PYTHON
// =============================================

function animarPaso(paso, veniaDeFila) {
    const n = numeroDe(paso.hilo);
    const chef = chefs.get(n);
    const conMutex = resultado.con_mutex;

    if (!chef) return;

    // La primera vez que aparece, toma su comanda.
    if (pedidosActuales.get(n) === "pendiente") {
        pedidosActuales.set(n, "tomado");
        estadoComanda(n, `En manos de C${n}`, "taken");
    }

    switch (paso.etapa) {

        // Con mutex: el lock está ocupado -> a la fila.
        case "esperar":
            ir(n, "fila");
            estadoFigura(n, "waiting");
            llevar(n, "⏳");
            hablar(n, `⏳ Ocupado por ${nombreBonito(duenoMutex || "otro")}`);
            estadoFogon(n, "⏳ En la fila del mutex", "waiting");
            break;

        // Adquiere el lock y entra a la sección crítica.
        case "entrar":
            ir(n, "zona");
            estadoFigura(n, "owner", "inside");
            llevar(n, "");
            hablar(
                n,
                veniaDeFila ? "✅ ¡Mi turno! Tomo el mutex" : "🔒 Tomo el mutex"
            );
            estadoFogon(n, "🔒 Tiene el mutex", "active owner");

            // Los demás avanzan en la fila.
            chefs.forEach((_, otro) => {
                if (chefs.get(otro).lugar === "fila") colocar(otro);
            });
            break;

        case "consultar":
            if (chef.lugar !== "zona") {
                ir(n, "zona");
                estadoFigura(n, "inside");
            }
            llevar(n, "👀");
            hablar(n, `👀 Veo ${paso.antes} ${paso.antes === 1 ? "unidad" : "unidades"}`);
            estadoFogon(
                n,
                `Consultar: hay ${paso.antes}`,
                "active" + (conMutex ? " owner" : "")
            );
            break;

        case "validar":
            llevar(n, paso.antes >= 1 ? "✓" : "✕");
            hablar(n, paso.antes >= 1 ? "✓ Alcanza" : "✕ No alcanza");
            estadoFogon(
                n,
                paso.antes >= 1 ? "Validar: alcanza" : "Validar: no alcanza",
                "active" + (conMutex ? " owner" : "")
            );
            break;

        case "reservar":
            chef.reservo = true;
            chef.dup = Boolean(paso.duplicada);

            if (chef.dup) {
                estadoFigura(n, "dup", conMutex ? "owner" : "");
                llevar(n, "⚠️");
                hablar(n, "⚠ ¡Usé un dato viejo!");
                estadoFogon(n, "⚠ Reserva duplicada", "conflict");
                estadoComanda(n, "⚠ Duplicada", "dup");
            } else {
                llevar(n, emojiRecurso());
                hablar(n, `${emojiRecurso()} ¡Lo tomé! Quedan ${paso.despues}`);
                estadoFogon(
                    n,
                    "✓ Reservó · actualiza stock",
                    "active" + (conMutex ? " owner" : "")
                );
                estadoComanda(n, "✅ Atendido", "done");
            }

            // Sin mutex se va de inmediato; con mutex
            // todavía tiene el lock hasta "salir".
            if (!conMutex) {
                despues(350, () => {
                    irAlPase(n);
                    estadoFogon(
                        n,
                        chef.dup ? "⚠ Entregó duplicado" : "✓ Plato entregado",
                        chef.dup ? "conflict" : "done"
                    );
                });
            }
            break;

        case "rechazar":
            estadoFigura(n, "sad", "shake", conMutex ? "owner" : "");
            llevar(n, "🚫");
            hablar(n, "🚫 ¡Ya no queda!");
            estadoFogon(n, "✕ Sin disponibilidad", "fail");
            estadoComanda(n, "❌ Rechazado", "fail");

            if (!conMutex) {
                despues(450, () => volverVacio(n));
            }
            break;

        // Libera el lock y se retira.
        case "salir":
            hablar(n, "🔓 Libero el mutex");

            if (chef.reservo) {
                estadoFigura(n, chef.dup ? "dup" : "");
                despues(300, () => irAlPase(n));
                estadoFogon(n, "✓ Plato entregado", "done");
            } else {
                estadoFigura(n, "sad");
                despues(300, () => volverVacio(n));
                estadoFogon(n, "✕ Sin disponibilidad", "fail");
            }
            break;
    }
}


// Color del resultado en el registro.
function colorResultado(paso) {
    if (paso.duplicada) return "orange";
    if (paso.etapa === "esperar") return "orange";
    if (paso.etapa === "reservar") return "green";
    if (paso.etapa === "rechazar") return "orange";

    if (["entrar", "consultar", "validar"].includes(paso.etapa)) {
        return "blue";
    }

    return "";
}


// Agregar una operacion a la tabla.
function agregarFila(paso) {
    const fila = crearElemento("tr", "new-row");

    if (
        $("highlight").checked &&
        ["entrar", "consultar", "validar", "reservar", "rechazar"]
            .includes(paso.etapa)
    ) {
        fila.classList.add("row-critical");
    }

    const columnas = [
        String(paso.paso).padStart(2, "0"),
        paso.hilo,
        paso.etapa.charAt(0).toUpperCase() + paso.etapa.slice(1),
        paso.antes
    ];

    for (const valor of columnas) {
        fila.append(crearElemento("td", "", valor));
    }

    const resultadoCelda = crearElemento("td");

    resultadoCelda.append(
        crearElemento("span", "pill " + colorResultado(paso), paso.mensaje)
    );

    fila.append(resultadoCelda);
    fila.append(crearElemento("td", "", paso.despues));

    $("log-body").append(fila);

    historial.push(paso);

    establecerTexto(
        "logs-count",
        `${historial.length} operaciones registradas`
    );
}


// Reproducir una operacion.
function reproducirPaso() {
    if (!resultado) {
        return;
    }

    if (indice >= resultado.movimientos.length) {
        terminar();
        return;
    }

    const paso = resultado.movimientos[indice];
    indice++;

    // Actualizar dueño y fila del mutex.
    const veniaDeFila = filaMutex.includes(paso.hilo);

    if (resultado.con_mutex) {
        if (paso.etapa === "esperar" && !veniaDeFila) {
            filaMutex.push(paso.hilo);
        }
        else if (paso.etapa === "entrar") {
            filaMutex = filaMutex.filter((h) => h !== paso.hilo);
            duenoMutex = paso.hilo;
        }
        else if (paso.etapa === "salir") {
            duenoMutex = null;
        }
    }

    // Contar resultados una sola vez por cocinero.
    const n = numeroDe(paso.hilo);

    if (
        (paso.etapa === "reservar" || paso.etapa === "rechazar") &&
        !reservasVistas.has(n)
    ) {
        reservasVistas.add(n);

        if (paso.etapa === "reservar") confirmados++;
        else rechazados++;
    }

    // El cocinero se mueve por la cocina.
    animarPaso(paso, veniaDeFila);

    pintarMutex();

    // Refrigerador.
    const recurso = $("resource-card");
    recurso.classList.remove("busy", "conflict");

    if (
        ["entrar", "consultar", "validar", "reservar", "rechazar"]
            .includes(paso.etapa)
    ) {
        recurso.classList.add("busy");
    }

    if (paso.duplicada) {
        recurso.classList.add("conflict");
    }

    recurso.classList.toggle("sold-out", paso.despues <= 0);

    establecerTexto("resource-count", paso.despues);
    pintarUnidades(paso.despues, resultado.stock_inicial);

    let mensajeRecurso = "● Disponible";

    if (paso.duplicada) mensajeRecurso = "⚠ Reserva duplicada";
    else if (paso.etapa === "esperar") mensajeRecurso = "🔒 Mutex ocupado";
    else if (paso.etapa === "reservar") mensajeRecurso = "● Reserva realizada";
    else if (paso.despues === 0) mensajeRecurso = "○ Sin stock";

    establecerTexto("resource-badge", mensajeRecurso);

    // Panel de sección crítica.
    establecerTexto(
        "critical-text",
        `${nombreBonito(paso.hilo)}: ${paso.mensaje}`
    );

    let estadoMutex = "◌ Sin bloqueo";

    if (paso.etapa === "esperar") {
        estadoMutex = "🔒 Ocupado · esperando";
    }
    else if (paso.etapa === "salir") {
        estadoMutex = "🔓 Mutex liberado";
    }
    else if (
        resultado.con_mutex &&
        ["entrar", "consultar", "validar", "reservar", "rechazar"]
            .includes(paso.etapa)
    ) {
        estadoMutex = "🔒 Mutex ocupado";
    }

    establecerTexto("critical-lock", estadoMutex);

    $("critical-info").classList.toggle(
        "active",
        $("highlight").checked &&
        ["entrar", "consultar", "validar", "reservar", "rechazar"]
            .includes(paso.etapa)
    );

    establecerTexto(
        "cook-progress",
        `Paso ${indice}: ${nombreBonito(paso.hilo)} · ${paso.etapa}`
    );

    agregarFila(paso);

    establecerTexto(
        "progress-label",
        `Paso ${indice} / ${resultado.movimientos.length}`
    );

    $("progress-fill").style.width =
        `${indice / resultado.movimientos.length * 100}%`;

    if (indice >= resultado.movimientos.length) {
        terminar();
    }
}


// Finalizar la simulacion.
function terminar() {
    limpiarTimer();

    if (!resultado) {
        return;
    }

    establecerTexto(
        "run-status",
        resultado.conflicto ? "Conflicto detectado" : "Simulación finalizada"
    );

    $("run-status").className =
        "stage-status" + (resultado.conflicto ? " warning" : "");

    establecerTexto("stat-stock", resultado.stock_final);
    establecerTexto("stat-reservas", resultado.reservas);
    establecerTexto("stat-rechazados", resultado.rechazados);
    establecerTexto("stat-conflictos", resultado.conflictos);

    establecerTexto("resource-count", resultado.stock_final);
    pintarUnidades(resultado.stock_final, resultado.stock_inicial);

    establecerTexto(
        "final-line",
        `Estado final: ${resultado.stock_final} ${resultado.recurso}`
    );

    const recurso = $("resource-card");
    recurso.classList.remove("busy");
    recurso.classList.toggle("conflict", resultado.conflicto);
    recurso.classList.toggle("sold-out", resultado.stock_final === 0);

    establecerTexto(
        "resource-badge",
        resultado.conflicto
            ? "⚠ Conflicto detectado"
            : resultado.stock_final === 0
                ? "○ Agotado"
                : "● Disponible"
    );

    establecerTexto("critical-text", resultado.mensaje);
    establecerTexto("critical-lock", "🔓 Finalizado");

    establecerTexto(
        "cook-progress",
        `Terminado: ${resultado.reservas} atendidos · ` +
        `${resultado.rechazados} rechazados · ` +
        `${resultado.conflictos} conflictos`
    );

    duenoMutex = null;
    filaMutex = [];
    pintarMutex();

    // Al final nadie está hablando.
    despues(1800, () => {
        chefs.forEach((chef) => chef.fig.classList.remove("talk"));
    });

    $("critical-info").classList.remove("active");

    $("pause").disabled = true;
    $("step").disabled = true;
    $("csv").disabled = historial.length === 0;

    $("run").disabled = false;
    $("compare-btn").disabled = false;

    establecerTexto("notice", resultado.mensaje);
}


// Reproducir automaticamente los movimientos.
function programar() {
    limpiarTimer();

    const token = secuencia;

    const avanzar = () => {
        if (token !== secuencia || pausado || !resultado) {
            return;
        }

        reproducirPaso();

        if (indice < resultado.movimientos.length && !pausado) {
            temporizador = setTimeout(
                avanzar,
                1100 / Number($("speed").value)
            );
        }
    };

    temporizador = setTimeout(
        avanzar,
        500 / Number($("speed").value)
    );
}


// Ejecutar los hilos reales en Python.
async function iniciar() {
    limpiarTimer();
    resultado = null;

    try {
        const config = seleccion();

        $("run").disabled = true;
        $("compare-btn").disabled = true;

        establecerTexto("notice", "Python está ejecutando los hilos...");

        const datos = await consultarAPI(config);

        resultado = datos;
        armarCocina(datos);

        establecerTexto(
            "notice",
            "Reproduciendo las operaciones registradas..."
        );

        programar();

    } catch (error) {
        $("run").disabled = false;
        $("compare-btn").disabled = false;

        establecerTexto("notice", "⚠ " + error.message);
    }
}


// Exportar el registro a CSV.
function descargarCSV() {
    if (!historial.length) return;

    const lineas = [
        [
            "Paso",
            "Hilo",
            "Operación",
            "Estado anterior",
            "Resultado",
            "Estado posterior"
        ],
        ...historial.map(paso => [
            paso.paso,
            paso.hilo,
            paso.etapa,
            paso.antes,
            paso.mensaje,
            paso.despues
        ])
    ];

    const escapar = valor =>
        '"' + String(valor ?? "").replaceAll('"', '""') + '"';

    const csv = "﻿" +
        lineas.map(fila => fila.map(escapar).join(";")).join("\r\n");

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);

    const enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = "gestion_de_pedidos_ejecucion.csv";
    enlace.click();

    setTimeout(() => URL.revokeObjectURL(url), 1000);
}


// Comparar las cuatro versiones.
async function comparar() {
    try {
        const config = seleccion();

        $("compare-btn").disabled = true;

        const opciones = [
            ["basico", false],
            ["basico", true],
            ["complejo", false],
            ["complejo", true]
        ];

        const resultados = await Promise.all(
            opciones.map(([tipo, con_mutex]) =>
                consultarAPI({
                    tipo,
                    con_mutex,
                    cocineros: config.cocineros,
                    stock: config.stock
                })
            )
        );

        $("compare-grid").replaceChildren();

        for (const r of resultados) {
            const tarjeta = crearElemento("article", "compare-card");

            tarjeta.append(
                crearElemento(
                    "h3",
                    "",
                    r.tipo === "basico" ? "🍗 Básico" : "🍝 Complejo"
                ),
                crearElemento(
                    "p",
                    "subtitle",
                    r.con_mutex ? "Con mutex" : "Sin mutex"
                ),
                crearElemento("div", "big", r.reservas),
                crearElemento("p", "subtitle", "reservas confirmadas"),
                crearElemento(
                    "div",
                    "compare-meta",
                    `Inicial: ${r.stock_inicial} · Final: ${r.stock_final}`
                ),
                crearElemento(
                    "div",
                    "compare-meta",
                    `Rechazados: ${r.rechazados} · Conflictos: ${r.conflictos}`
                ),
                crearElemento(
                    "div",
                    "compare-result" + (r.conflicto ? " bad" : ""),
                    r.conflicto
                        ? "⚠ Condición de carrera"
                        : "✓ Inventario consistente"
                )
            );

            $("compare-grid").append(tarjeta);
        }

    } catch (error) {
        establecerTexto("notice", "⚠ " + error.message);

    } finally {
        $("compare-btn").disabled = false;
    }
}


// EVENTOS DE LA INTERFAZ

$("version").addEventListener("change", () => {
    try {
        cambiarModo();
        vistaPrevia();
    } catch (error) {
        establecerTexto("notice", error.message);
    }
});

$("stock").addEventListener("input", vistaPrevia);
$("cocineros").addEventListener("input", vistaPrevia);

$("speed").addEventListener("input", () => {
    establecerTexto("speed-label", $("speed").value + "×");
});

$("run").addEventListener("click", iniciar);

$("pause").addEventListener("click", () => {
    pausado = !pausado;

    $("pause").textContent = pausado ? "▶ Continuar" : "⏸ Pausar";

    if (pausado) {
        limpiarTimer();
    } else {
        programar();
    }
});

$("step").addEventListener("click", () => {
    pausado = true;
    limpiarTimer();

    $("pause").textContent = "▶ Continuar";
    reproducirPaso();
});

$("restart").addEventListener("click", () => {
    if (!resultado) return;

    limpiarTimer();
    armarCocina(resultado);
    programar();
});

$("csv").addEventListener("click", descargarCSV);
$("compare-btn").addEventListener("click", comparar);

// Si cambia el tamaño de la ventana, recolocar a todos.
window.addEventListener("resize", () => {
    chefs.forEach((_, numero) => colocar(numero, false));
});

// Estado inicial de la página.
try {
    cambiarModo();
    vistaPrevia();
} catch (error) {
    console.error(error);
}