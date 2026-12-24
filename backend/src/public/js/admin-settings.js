(function () {
  'use strict';
  document.querySelectorAll('[data-color-for]').forEach(function (picker) {
    var input = document.getElementById(picker.getAttribute('data-color-for'));
    picker.addEventListener('input', function () {
      input.value = picker.value;
    });
    input.addEventListener('input', function () {
      if (/^#[0-9a-f]{6}$/i.test(input.value)) picker.value = input.value;
    });
  });
})();
